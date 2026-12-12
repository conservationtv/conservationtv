//! Files the agent writes that carry secrets (camera credentials, forward tokens): only the agent's user may read them,
//! from the moment they exist, and a reader never sees one half-written.

use std::path::Path;

/// Writes `contents` to `path` in place of what was there: into a file beside it, readable by the agent's user alone
/// from the start (on Unix; elsewhere the directory's own access applies), renamed over it once written.
pub async fn write_private(path: &Path, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    let path = path.to_owned();
    let contents = contents.as_ref().to_owned();
    tokio::task::spawn_blocking(move || {
        use std::io::Write as _;
        let mut written = path.clone().into_os_string();
        written.push(format!(".{}.tmp", std::process::id()));
        let written = std::path::PathBuf::from(written);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&written)?;
        file.write_all(&contents)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&written, &path)
    })
    .await
    .map_err(std::io::Error::other)?
}
