//! The store the agent installs the binaries it runs into: `@conservationtv/converge/binaries` (BinaryStore,
//! packages/converge/src/binaries). Manifests are the same JSON as the TypeScript's, so the same pinned releases are
//! installed the same way: downloaded, checked against their checksum, unpacked, made executable and checked, in a
//! staging folder, then moved into `<directory>/<name>/<version>-<checksum>/` and recorded in `.installs.json`.
//!
//! What's installed is known from its records. A folder without a record is what an interrupted install left behind:
//! it's never taken for an install, and the next prune removes it. Changes to the records happen one at a time, in the
//! order they're made, and a lookup sees every change asked for before it; downloading and unpacking happen outside
//! that order, so installs still run side by side. One store per directory.
//!
//! What every store is downloading and installing now, and what failed lately, is kept in [`Downloads`]: one the
//! agent's stores share, which its API follows (`activity.events`).
//!
//! [`manifests`] has the releases the agent runs (MediaMTX, the moq CLI), which builds carry which (variants), and
//! which encoder the moq CLI makes sizes with.

pub mod manifests;

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context as _, bail};
use futures_util::StreamExt as _;
use serde::{Deserialize, Serialize};
use sha2::Digest as _;
use tokio::io::AsyncWriteExt as _;
use tokio::sync::{Mutex, OnceCell, watch};

use crate::converge::Cancel;

/// One platform's download.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Artifact {
    pub url: String,
    /// `sha256:<hex>` or `sha512:<hex>`.
    pub checksum: String,
    /// `file`, `gzip`, `bzip2`, `tar` (any compression) or `zip`.
    pub format: String,
    /// The executable's path inside the archive; the name (with `.exe` on Windows) at the top level if not given.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// A version of a binary, with a download for each platform it runs on, keyed as Node names platforms
/// (`darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`): see [`platform`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    pub artifacts: BTreeMap<String, Artifact>,
}

/// A binary installed and ready to run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub name: String,
    pub version: String,
    /// Tells installs apart: `<version>-<checksum prefix>`.
    pub id: String,
    /// The executable.
    pub path: PathBuf,
    /// Everything the download unpacked to.
    pub directory: PathBuf,
    /// ISO 8601.
    pub installed_at: String,
}

/// This machine's key into a manifest's artifacts, as Node's `${process.platform}-${process.arch}`.
pub fn platform() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    format!("{os}-{arch}")
}

/// This platform's artifact, with its path filled in.
pub fn artifact_for(manifest: &Manifest) -> anyhow::Result<(Artifact, String)> {
    let key = platform();
    let Some(artifact) = manifest.artifacts.get(&key) else {
        bail!(
            "No {} {} download for {key}",
            manifest.name,
            manifest.version
        );
    };
    let executable = if cfg!(windows) {
        format!("{}.exe", manifest.name)
    } else {
        manifest.name.clone()
    };
    let path = artifact.path.clone().unwrap_or(executable);
    if Path::new(&path).is_absolute() || path.split(['/', '\\']).any(|part| part == "..") {
        bail!("{}'s path {path} is not inside its archive", manifest.name);
    }
    Ok((artifact.clone(), path))
}

/// An install's id: its version, and enough of its checksum to tell re-published downloads apart.
pub fn id_of(manifest: &Manifest) -> anyhow::Result<String> {
    let (artifact, _) = artifact_for(manifest)?;
    let hex = artifact.checksum.split(':').nth(1).unwrap_or_default();
    Ok(format!(
        "{}-{}",
        manifest.version,
        &hex[..hex.len().min(16)]
    ))
}

/// What a store knows about one install, as the TypeScript store writes it: its files live in the store's directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallRecord {
    name: String,
    /// The install's folder: its version and the start of its checksum.
    id: String,
    manifest: Manifest,
    /// The executable, relative to the install's folder.
    path: String,
    installed_at: String,
}

const STAGING: &str = ".staging-";
const RECORDS: &str = ".installs.json";
/// How long a binary has to report its version: some are slow to start, and macOS scans a new binary first.
const VERSION_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a failed install is kept in [`Downloads`], for the studio to say why.
const FAILED_KEPT: Duration = Duration::from_secs(5 * 60);

/// What an install is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadStage {
    /// Fetching the release.
    Downloading,
    /// Unpacking the verified download.
    Unpacking,
    /// Checking the executable reports its version, and moving it into place.
    Checking,
    /// Failed: see its error.
    Failed,
}

/// One install, as [`Downloads`] keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Download {
    pub name: String,
    pub version: String,
    pub stage: DownloadStage,
    /// Of the release, so far.
    pub received_bytes: u64,
    /// The release's size, as its server said it (`Content-Length`), if it did.
    pub total_bytes: Option<u64>,
    /// ISO 8601.
    pub started_at: String,
    /// Why it failed, once it has.
    pub error: Option<String>,
}

/// How often an install's progress tells those following [`Downloads`] how much has arrived: its stages, its size and
/// its end are told at once.
const PROGRESS_EVERY: Duration = Duration::from_millis(200);

/// An install in [`Downloads`], and when it failed, if it has.
struct Entry {
    id: u64,
    download: Download,
    failed_at: Option<Instant>,
    /// When its progress was last told.
    told_at: Instant,
}

#[derive(Default)]
struct Tracked {
    next: u64,
    entries: Vec<Entry>,
}

struct Shared {
    tracked: parking_lot::Mutex<Tracked>,
    /// Told each time the installs change (by [`PROGRESS_EVERY`] at most for the bytes arriving).
    changed: watch::Sender<()>,
}

impl Default for Shared {
    fn default() -> Self {
        Self {
            tracked: parking_lot::Mutex::default(),
            changed: watch::Sender::new(()),
        }
    }
}

/// What the stores reporting to it are installing now, and those that failed in the last few minutes
/// ([`FAILED_KEPT`]). Cloned, it is the same one: the agent gives its stores one (`Services::downloads`), so its API
/// sees every install, whichever runtime asked for it. An install that was found, or was cancelled, isn't kept.
/// [`Downloads::changes`] follows them; a failed install's leaving the list isn't told, only seen by the next
/// [`Downloads::list`].
#[derive(Clone, Default)]
pub struct Downloads(Arc<Shared>);

impl Downloads {
    pub fn new() -> Self {
        Self::default()
    }

    /// Each install running, and each that failed lately, in the order they started.
    pub fn list(&self) -> Vec<Download> {
        let mut tracked = self.0.tracked.lock();
        tracked
            .entries
            .retain(|entry| entry.failed_at.is_none_or(|at| at.elapsed() < FAILED_KEPT));
        tracked
            .entries
            .iter()
            .map(|entry| entry.download.clone())
            .collect()
    }

    /// Changed each time the installs do: one starting, moving on a stage, failing or ending at once, and the bytes
    /// arriving every [`PROGRESS_EVERY`] at most.
    pub fn changes(&self) -> watch::Receiver<()> {
        self.0.changed.subscribe()
    }

    fn tell(&self) {
        self.0.changed.send_replace(());
    }

    /// An install of `manifest` starting: it replaces any of the same release that failed before.
    fn start(&self, manifest: &Manifest) -> Progress {
        let id = {
            let mut tracked = self.0.tracked.lock();
            tracked.entries.retain(|entry| {
                entry.failed_at.is_none()
                    || entry.download.name != manifest.name
                    || entry.download.version != manifest.version
            });
            tracked.next += 1;
            let id = tracked.next;
            tracked.entries.push(Entry {
                id,
                download: Download {
                    name: manifest.name.clone(),
                    version: manifest.version.clone(),
                    stage: DownloadStage::Downloading,
                    received_bytes: 0,
                    total_bytes: None,
                    started_at: now_iso(),
                    error: None,
                },
                failed_at: None,
                told_at: Instant::now(),
            });
            id
        };
        self.tell();
        Progress {
            downloads: self.clone(),
            id,
        }
    }

    /// Changes install `id`'s entry, and tells those following if `change` says to.
    fn change(&self, id: u64, change: impl FnOnce(&mut Entry) -> bool) {
        let tell = self
            .0
            .tracked
            .lock()
            .entries
            .iter_mut()
            .find(|entry| entry.id == id)
            .is_some_and(change);
        if tell {
            self.tell();
        }
    }
}

/// One install's entry in [`Downloads`], updated as it goes. Dropped, it is removed, unless it failed.
struct Progress {
    downloads: Downloads,
    id: u64,
}

impl Progress {
    fn stage(&self, stage: DownloadStage) {
        self.downloads.change(self.id, |entry| {
            entry.download.stage = stage;
            true
        });
    }

    fn size(&self, total: Option<u64>) {
        self.downloads.change(self.id, |entry| {
            entry.download.total_bytes = total;
            true
        });
    }

    fn received(&self, bytes: u64) {
        self.downloads.change(self.id, |entry| {
            entry.download.received_bytes += bytes;
            let all = entry.download.total_bytes == Some(entry.download.received_bytes);
            if !all && entry.told_at.elapsed() < PROGRESS_EVERY {
                return false;
            }
            entry.told_at = Instant::now();
            true
        });
    }

    fn failed(&self, error: &anyhow::Error) {
        self.downloads.change(self.id, |entry| {
            entry.download.stage = DownloadStage::Failed;
            entry.download.error = Some(format!("{error:#}"));
            entry.failed_at = Some(Instant::now());
            true
        });
    }
}

impl Drop for Progress {
    fn drop(&mut self) {
        let removed = {
            let mut tracked = self.downloads.0.tracked.lock();
            let before = tracked.entries.len();
            tracked
                .entries
                .retain(|entry| entry.id != self.id || entry.failed_at.is_some());
            tracked.entries.len() != before
        };
        if removed {
            self.downloads.tell();
        }
    }
}

/// The records as last saved, restored on first use.
#[derive(Default)]
struct Records {
    restored: bool,
    records: Vec<InstallRecord>,
}

/// Binaries vendored into a directory, any number of versions of each side by side.
pub struct BinaryStore {
    directory: PathBuf,
    cache: Option<PathBuf>,
    http: reqwest::Client,
    /// Every change and lookup, one at a time.
    records: Mutex<Records>,
    /// The cache's records, read once.
    cached: OnceCell<Vec<InstallRecord>>,
    /// Staging folders of installs still running, which a prune must leave alone.
    staging: parking_lot::Mutex<HashSet<PathBuf>>,
    /// Where its installs are reported.
    downloads: Downloads,
}

impl BinaryStore {
    /// A store in `directory`, looking in `cache` (installed ahead of time, read-only) first.
    pub fn new(directory: impl Into<PathBuf>, cache: Option<PathBuf>) -> Self {
        Self {
            directory: directory.into(),
            cache,
            http: reqwest::Client::new(),
            records: Mutex::new(Records::default()),
            cached: OnceCell::new(),
            staging: parking_lot::Mutex::new(HashSet::new()),
            downloads: Downloads::new(),
        }
    }

    /// The store, reporting its installs to `downloads` rather than its own.
    #[must_use]
    pub fn reporting_to(mut self, downloads: &Downloads) -> Self {
        self.downloads = downloads.clone();
        self
    }

    /// The store's own directory.
    pub fn directory(&self) -> &Path {
        &self.directory
    }

    /// The install of `manifest` for this platform, if it is installed (here or in the cache).
    pub async fn find(&self, manifest: &Manifest) -> Option<Installed> {
        let id = id_of(manifest).ok()?;
        if let Some(found) = self.cached_install(&manifest.name, &id).await {
            return Some(found);
        }
        let mut records = self.records.lock().await;
        self.restore(&mut records).await.ok()?;
        let record = records
            .records
            .iter()
            .find(|record| record.name == manifest.name && record.id == id)?;
        exists(&executable(&self.directory, record))
            .await
            .then(|| installed(&self.directory, record))
    }

    /// Installs `manifest` for this platform, checking that the executable reports `version_args`' output (when
    /// given: `["--version"]`, say) without failing.
    pub async fn install(
        &self,
        manifest: &Manifest,
        version_args: &[&str],
        cancel: Cancel,
    ) -> anyhow::Result<Installed> {
        if let Some(found) = self.find(manifest).await {
            return Ok(found);
        }
        let (artifact, path) = artifact_for(manifest)?;
        let staging = self
            .directory
            .join(&manifest.name)
            .join(format!("{STAGING}{}", uuid::Uuid::new_v4()));
        self.staging.lock().insert(staging.clone());
        let progress = self.downloads.start(manifest);
        // A cancelled install isn't a failure: it is dropped from the downloads, as a finished one is.
        let outcome = tokio::select! {
            outcome = self.stage(manifest, &artifact, &path, &staging, version_args, &progress) => {
                outcome.inspect_err(|error| progress.failed(error))
            }
            () = cancel.cancelled() => Err(anyhow::anyhow!("Installing {} {} was cancelled", manifest.name, manifest.version)),
        };
        drop(progress);
        self.staging.lock().remove(&staging);
        let _ = tokio::fs::remove_dir_all(&staging).await;
        outcome
    }

    /// Downloads, checks and unpacks into `staging`, then commits.
    async fn stage(
        &self,
        manifest: &Manifest,
        artifact: &Artifact,
        path: &str,
        staging: &Path,
        version_args: &[&str],
        progress: &Progress,
    ) -> anyhow::Result<Installed> {
        let files = staging.join("files");
        tokio::fs::create_dir_all(&files).await?;
        let downloaded = staging.join("download");
        download(&self.http, artifact, &downloaded, progress).await?;
        progress.stage(DownloadStage::Unpacking);
        unpack(&artifact.format, &downloaded, &files, path).await?;
        progress.stage(DownloadStage::Checking);
        let executable = files.join(path);
        if !exists(&executable).await {
            bail!("{} has no {path} in it", artifact.url);
        }
        make_executable(&executable).await?;
        if !version_args.is_empty() {
            reports_version(manifest, &executable, version_args).await?;
        }
        let record = InstallRecord {
            name: manifest.name.clone(),
            id: id_of(manifest)?,
            manifest: manifest.clone(),
            path: path.to_owned(),
            installed_at: now_iso(),
        };
        self.commit(record, &files).await
    }

    /// Moves a finished install's files into place, then saves its record. Another install of the same download may
    /// have got there first; if so, that one is used.
    async fn commit(&self, record: InstallRecord, files: &Path) -> anyhow::Result<Installed> {
        let mut records = self.records.lock().await;
        self.restore(&mut records).await?;
        let root = &self.directory;
        if let Some(existing) = records
            .records
            .iter()
            .find(|other| other.name == record.name && other.id == record.id)
            && exists(&executable(root, existing)).await
        {
            return Ok(installed(root, existing));
        }
        let folder = folder_of(root, &record);
        // Anything already here has no record: an install interrupted after moving its files, before saving.
        let _ = tokio::fs::remove_dir_all(&folder).await;
        tokio::fs::rename(files, &folder)
            .await
            .with_context(|| format!("Moving {} into place", record.name))?;
        let mut next: Vec<InstallRecord> = records
            .records
            .iter()
            .filter(|other| other.name != record.name || other.id != record.id)
            .cloned()
            .collect();
        next.push(record.clone());
        self.save(&mut records, next).await?;
        Ok(installed(root, &record))
    }

    /// `find`, else `install`.
    pub async fn ensure(
        &self,
        manifest: &Manifest,
        version_args: &[&str],
        cancel: Cancel,
    ) -> anyhow::Result<Installed> {
        if let Some(found) = self.find(manifest).await {
            return Ok(found);
        }
        self.install(manifest, version_args, cancel).await
    }

    /// Every install of the binary `name` in the store's own directory, most recently installed first.
    pub async fn list(&self, name: &str) -> anyhow::Result<Vec<Installed>> {
        let mut records = self.records.lock().await;
        self.restore(&mut records).await?;
        Ok(newest_first(&records.records, name)
            .into_iter()
            .map(|record| installed(&self.directory, record))
            .collect())
    }

    /// Removes every install of `keep`'s binary but `keep` and the `spare` most recent others, along with anything
    /// left half-installed by an interrupted install.
    pub async fn prune(&self, keep: &Installed, spare: usize) -> anyhow::Result<()> {
        let mut records = self.records.lock().await;
        self.restore(&mut records).await?;
        let mut kept: HashSet<String> = newest_first(&records.records, &keep.name)
            .into_iter()
            .filter(|record| record.id != keep.id)
            .take(spare)
            .map(|record| record.id.clone())
            .collect();
        kept.insert(keep.id.clone());
        let next: Vec<InstallRecord> = records
            .records
            .iter()
            .filter(|record| record.name != keep.name || kept.contains(&record.id))
            .cloned()
            .collect();
        self.save(&mut records, next).await?;
        let root = self.directory.join(&keep.name);
        let Ok(mut entries) = tokio::fs::read_dir(&root).await else {
            return Ok(());
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if kept.contains(&name) || self.staging.lock().contains(&path) {
                continue;
            }
            let _ = tokio::fs::remove_dir_all(&path).await;
        }
        Ok(())
    }

    /// Removes every install of the binary `name`.
    pub async fn remove(&self, name: &str) -> anyhow::Result<()> {
        let mut records = self.records.lock().await;
        self.restore(&mut records).await?;
        let next = records
            .records
            .iter()
            .filter(|record| record.name != name)
            .cloned()
            .collect();
        self.save(&mut records, next).await?;
        let _ = tokio::fs::remove_dir_all(self.directory.join(name)).await;
        Ok(())
    }

    /// Restores the records the first time they're needed, dropping any whose files have gone.
    async fn restore(&self, records: &mut Records) -> anyhow::Result<()> {
        if records.restored {
            return Ok(());
        }
        let restored = read_records(&self.directory.join(RECORDS)).await?;
        let mut present = Vec::new();
        for record in restored {
            if exists(&executable(&self.directory, &record)).await {
                present.push(record);
            }
        }
        records.records = present;
        records.restored = true;
        Ok(())
    }

    /// Saves every record: a new file renamed over the old, so an interrupted save leaves the previous records whole.
    async fn save(&self, records: &mut Records, next: Vec<InstallRecord>) -> anyhow::Result<()> {
        let path = self.directory.join(RECORDS);
        tokio::fs::create_dir_all(&self.directory).await?;
        let written = self
            .directory
            .join(format!("{RECORDS}.{}", uuid::Uuid::new_v4()));
        tokio::fs::write(&written, serde_json::to_vec_pretty(&next)?).await?;
        tokio::fs::rename(&written, &path).await?;
        records.records = next;
        Ok(())
    }

    /// The cache's install, if there's a cache and it has one. A cache that's missing or unreadable is empty.
    async fn cached_install(&self, name: &str, id: &str) -> Option<Installed> {
        let cache = self.cache.as_ref()?;
        let records = self
            .cached
            .get_or_init(|| async { read_records(&cache.join(RECORDS)).await.unwrap_or_default() })
            .await;
        let record = records
            .iter()
            .find(|record| record.name == name && record.id == id)?;
        exists(&executable(cache, record))
            .await
            .then(|| installed(cache, record))
    }
}

async fn read_records(path: &Path) -> anyhow::Result<Vec<InstallRecord>> {
    match tokio::fs::read(path).await {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("{} doesn't parse", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

fn newest_first<'a>(records: &'a [InstallRecord], name: &str) -> Vec<&'a InstallRecord> {
    let mut found: Vec<&InstallRecord> = records
        .iter()
        .filter(|record| record.name == name)
        .collect();
    found.sort_by(|a, b| b.installed_at.cmp(&a.installed_at));
    found
}

fn folder_of(root: &Path, record: &InstallRecord) -> PathBuf {
    root.join(&record.name).join(&record.id)
}

fn executable(root: &Path, record: &InstallRecord) -> PathBuf {
    folder_of(root, record).join(&record.path)
}

fn installed(root: &Path, record: &InstallRecord) -> Installed {
    let directory = folder_of(root, record);
    Installed {
        name: record.name.clone(),
        version: record.manifest.version.clone(),
        id: record.id.clone(),
        path: directory.join(&record.path),
        directory,
        installed_at: record.installed_at.clone(),
    }
}

async fn exists(path: &Path) -> bool {
    tokio::fs::metadata(path).await.is_ok()
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Downloads `artifact` to `path`, hashing as it goes, and fails if the checksum doesn't match. What has arrived is told
/// to `progress` as it does.
async fn download(
    http: &reqwest::Client,
    artifact: &Artifact,
    path: &Path,
    progress: &Progress,
) -> anyhow::Result<()> {
    let (algorithm, expected) = artifact
        .checksum
        .split_once(':')
        .unwrap_or(("sha256", &artifact.checksum));
    let mut hasher: Box<dyn sha2::digest::DynDigest + Send> = match algorithm {
        "sha256" => Box::new(sha2::Sha256::new()),
        "sha512" => Box::new(sha2::Sha512::new()),
        other => bail!(
            "{} has a checksum by {other}, which isn't supported",
            artifact.url
        ),
    };
    let response = http
        .get(&artifact.url)
        .send()
        .await
        .with_context(|| format!("Downloading {} failed", artifact.url))?;
    if !response.status().is_success() {
        bail!(
            "Downloading {} failed: {}",
            artifact.url,
            response.status().as_u16()
        );
    }
    progress.size(response.content_length());
    let mut file = tokio::fs::File::create(path).await?;
    let mut body = response.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.with_context(|| format!("Downloading {} failed", artifact.url))?;
        hasher.update(&chunk);
        file.write_all(&chunk).await?;
        progress.received(chunk.len() as u64);
    }
    file.flush().await?;
    if hex::encode(hasher.finalize()) != expected {
        bail!("{} doesn't match its checksum", artifact.url);
    }
    Ok(())
}

/// Unpacks a verified download into an empty folder, as its format says.
async fn unpack(format: &str, download: &Path, into: &Path, path: &str) -> anyhow::Result<()> {
    let (download, into, target) = (download.to_owned(), into.to_owned(), into.join(path));
    match format {
        "file" => {
            create_parent(&target).await?;
            tokio::fs::rename(&download, &target).await?;
        }
        "gzip" => {
            create_parent(&target).await?;
            blocking(move || {
                let mut decoder = flate2::read::GzDecoder::new(std::fs::File::open(&download)?);
                std::io::copy(&mut decoder, &mut std::fs::File::create(&target)?)?;
                Ok(())
            })
            .await?;
        }
        "bzip2" => {
            // Not read natively: the system's `bzip2`, as the TypeScript store uses.
            let compressed = PathBuf::from(format!("{}.bz2", target.display()));
            create_parent(&compressed).await?;
            tokio::fs::rename(&download, &compressed).await?;
            command("bzip2", &["-d".as_ref(), compressed.as_os_str()]).await?;
        }
        "tar" => {
            let gzipped = magic(&download).await?.starts_with(&[0x1f, 0x8b]);
            let plain = !gzipped && is_plain_tar(&download).await;
            if gzipped || plain {
                blocking(move || {
                    let file = std::fs::File::open(&download)?;
                    if gzipped {
                        tar::Archive::new(flate2::read::GzDecoder::new(file)).unpack(&into)?;
                    } else {
                        tar::Archive::new(file).unpack(&into)?;
                    }
                    Ok(())
                })
                .await?;
            } else {
                // Another compression (bzip2, xz, zstd): the system's `tar` works it out for itself.
                command(
                    "tar",
                    &[
                        "-xf".as_ref(),
                        download.as_os_str(),
                        "-C".as_ref(),
                        into.as_os_str(),
                    ],
                )
                .await?;
            }
        }
        "zip" => {
            blocking(move || {
                let mut archive = zip::ZipArchive::new(std::fs::File::open(&download)?)?;
                archive.extract(&into)?;
                Ok(())
            })
            .await?;
        }
        other => bail!("No unpacker for the format \"{other}\""),
    }
    Ok(())
}

async fn create_parent(path: &Path) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    Ok(())
}

async fn magic(path: &Path) -> anyhow::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt as _;
    let mut file = tokio::fs::File::open(path).await?;
    let mut buffer = vec![0u8; 512];
    let read = file.read(&mut buffer).await?;
    buffer.truncate(read);
    Ok(buffer)
}

/// Whether the download is an uncompressed tarball: `ustar` at offset 257.
async fn is_plain_tar(path: &Path) -> bool {
    magic(path)
        .await
        .is_ok_and(|header| header.len() >= 262 && &header[257..262] == b"ustar")
}

async fn blocking(
    work: impl FnOnce() -> anyhow::Result<()> + Send + 'static,
) -> anyhow::Result<()> {
    tokio::task::spawn_blocking(work)
        .await
        .context("Unpacking panicked")?
}

async fn command(program: &str, args: &[&std::ffi::OsStr]) -> anyhow::Result<()> {
    let output = tokio::process::Command::new(program)
        .args(args)
        .kill_on_drop(true)
        .output()
        .await
        .with_context(|| format!("Running {program} failed"))?;
    if !output.status.success() {
        bail!(
            "{program} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

#[cfg(unix)]
async fn make_executable(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).await?;
    Ok(())
}

#[cfg(not(unix))]
async fn make_executable(_path: &Path) -> anyhow::Result<()> {
    Ok(())
}

/// Runs the binary with `args` and requires its output to mention the manifest's version, so a URL pointing at the
/// wrong release is never installed. The version may follow a letter (`v1.21.2`, `jq-1.8.2`) but not be part of a
/// longer version (`1.21.20`, `11.21.2`).
pub async fn reports_version(
    manifest: &Manifest,
    path: &Path,
    args: &[&str],
) -> anyhow::Result<()> {
    let label = args.join(" ");
    let run = tokio::process::Command::new(path)
        .args(args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = match tokio::time::timeout(VERSION_TIMEOUT, run).await {
        Err(_) => bail!(
            "Running {} {label} failed: no answer within {}s",
            manifest.name,
            VERSION_TIMEOUT.as_secs()
        ),
        Ok(Err(error)) => bail!("Running {} {label} failed: {error}", manifest.name),
        Ok(Ok(output)) => output,
    };
    if !output.status.success() {
        bail!(
            "Running {} {label} failed: {}",
            manifest.name,
            output.status
        );
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let text = format!("{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
    if !mentions_version(&text, &manifest.version) {
        let first = stdout.trim().lines().next().unwrap_or_default();
        bail!(
            "Asked for {} {}, but `{label}` reports \"{first}\"",
            manifest.name,
            manifest.version
        );
    }
    Ok(())
}

/// Whether `text` mentions `version` (its `v` dropped) on its own: not preceded by a digit or `.`, nor followed by a
/// digit or `.<digit>`.
pub fn mentions_version(text: &str, version: &str) -> bool {
    let version = version.strip_prefix('v').unwrap_or(version);
    if version.is_empty() {
        return false;
    }
    let bytes = text.as_bytes();
    text.match_indices(version).any(|(at, _)| {
        let before = at.checked_sub(1).map(|index| bytes[index]);
        let after = bytes.get(at + version.len()).copied();
        let after_next = bytes.get(at + version.len() + 1).copied();
        let preceded = before.is_some_and(|byte| byte.is_ascii_digit() || byte == b'.');
        let followed = after.is_some_and(|byte| byte.is_ascii_digit())
            || (after == Some(b'.') && after_next.is_some_and(|byte| byte.is_ascii_digit()));
        !preceded && !followed
    })
}
