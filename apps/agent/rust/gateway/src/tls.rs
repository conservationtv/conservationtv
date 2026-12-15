//! The certificate MediaMTX serves TLS with, from the studio API's configuration: the gateway's hostname, its chain and
//! its key. MediaMTX reads them from files, and reads a file again only when its config names a different one, so each
//! certificate is written under a name of its own, from its digest, and the config changing to name it is what makes
//! MediaMTX pick it up. Whatever else is in the directory is from an earlier certificate, and removed.

use std::path::{Path, PathBuf};

use conservationtv_studio_sdk::versions::device_configuration_get_v6::MediamtxTls;
use sha2::{Digest as _, Sha256};

/// Where MediaMTX reads the certificate and key from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TlsFiles {
    pub hostname: String,
    pub certificate: PathBuf,
    pub key: PathBuf,
}

/// The files for `tls` under `directory`, written if they are not there, with any other certificate's removed.
pub async fn write_tls_files(directory: &Path, tls: &MediamtxTls) -> anyhow::Result<TlsFiles> {
    tokio::fs::create_dir_all(directory).await?;
    let digest = &hex::encode(Sha256::digest(tls.certificate.as_bytes()))[..16];
    let certificate_name = format!("{digest}.crt");
    let key_name = format!("{digest}.key");
    let mut entries = tokio::fs::read_dir(directory).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        if name != certificate_name.as_str() && name != key_name.as_str() {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
    let certificate = directory.join(&certificate_name);
    let key = directory.join(&key_name);
    tokio::fs::write(&certificate, &tls.certificate).await?;
    write_private(&key, tls.private_key.as_bytes()).await?;
    Ok(TlsFiles {
        hostname: tls.hostname.clone(),
        certificate,
        key,
    })
}

/// Writes `contents` to `path`, readable by the agent's user alone.
async fn write_private(path: &Path, contents: &[u8]) -> anyhow::Result<()> {
    tokio::fs::write(path, contents).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
    }
    Ok(())
}

/// Removes every certificate written.
pub async fn remove_tls_files(directory: &Path) -> anyhow::Result<()> {
    match tokio::fs::remove_dir_all(directory).await {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}
