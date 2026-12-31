use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use russh_sftp::client::SftpSession;
use tempfile::TempPath;
use tokio::io::AsyncRead;
use tokio::sync::watch;

use super::{check_destination, copy_stream, Replacement, TransferOutcome};
use crate::sftp::local::modified_seconds;

fn verify(path: &Path, replace: Option<Replacement>) -> io::Result<Option<fs::Permissions>> {
    let current = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Some(meta),
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "only an existing regular file can be replaced",
            ))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let snapshot = current.as_ref().map(|meta| Replacement {
        size: Some(meta.len()),
        modified_at: modified_seconds(meta),
    });
    check_destination(replace, snapshot)?;
    Ok(current.map(|meta| meta.permissions()))
}

fn prepare(path: &Path, replace: Option<Replacement>) -> io::Result<(fs::File, TempPath)> {
    verify(path, replace)?;
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "download needs a filename"))?;
    let temp = tempfile::Builder::new()
        .prefix(".luma-")
        .suffix(".part")
        .tempfile_in(parent)?;
    Ok(temp.into_parts())
}

pub(super) async fn download_task(
    client: Arc<SftpSession>,
    remote_path: String,
    local_path: PathBuf,
    total: Option<u64>,
    replace: Option<Replacement>,
    cancel: watch::Receiver<bool>,
    on_progress: impl FnMut(u64),
) -> TransferOutcome {
    match client.open(remote_path).await {
        Ok(mut source) => save(&mut source, local_path, total, replace, cancel, on_progress).await,
        Err(error) => TransferOutcome::Failed {
            transferred: 0,
            message: format!("could not open download source: {error}"),
        },
    }
}

async fn save(
    source: &mut (impl AsyncRead + Unpin),
    path: PathBuf,
    total: Option<u64>,
    replace: Option<Replacement>,
    cancel: watch::Receiver<bool>,
    on_progress: impl FnMut(u64),
) -> TransferOutcome {
    let dest = path.clone();
    let temporary = tokio::task::spawn_blocking(move || prepare(&dest, replace)).await;
    let (file, part) = match temporary
        .map_err(io::Error::other)
        .and_then(|result| result)
    {
        Ok(temp) => temp,
        Err(error) => {
            return TransferOutcome::Failed {
                transferred: 0,
                message: format!("could not prepare download: {error}"),
            }
        }
    };
    let mut destination = tokio::fs::File::from_std(file);
    let copied = copy_stream(source, &mut destination, total, cancel.clone(), on_progress).await;
    let transferred = match copied {
        Ok(n) => n,
        Err(error) => return error.outcome("download"),
    };

    if let Err(error) = destination.sync_all().await {
        return TransferOutcome::Failed {
            transferred,
            message: format!("could not flush download: {error}"),
        };
    }
    drop(destination);
    let result = tokio::task::spawn_blocking(move || -> io::Result<bool> {
        let permissions = verify(&path, replace)?;
        if *cancel.borrow() {
            return Ok(false);
        }
        if let Some(permissions) = permissions {
            #[cfg(unix)]
            let permissions = {
                use std::os::unix::fs::PermissionsExt;
                fs::Permissions::from_mode(permissions.mode() & 0o777)
            };
            fs::set_permissions(&part, permissions)?;
            part.persist(path).map_err(|error| error.error)?;
        } else {
            part.persist_noclobber(path).map_err(|error| error.error)?;
        }
        Ok(true)
    })
    .await;
    match result.map_err(io::Error::other).and_then(|result| result) {
        Ok(true) => TransferOutcome::Completed { transferred },
        Ok(false) => TransferOutcome::Cancelled { transferred },
        Err(error) => TransferOutcome::Failed {
            transferred,
            message: format!("could not finish download: {error}"),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use tokio::io::AsyncWriteExt;

    const OLD: &[u8] = b"the previous copy";
    const NEW: &[u8] = b"new data";

    fn approval(path: &Path) -> Replacement {
        let metadata = fs::metadata(path).unwrap();
        Replacement {
            size: Some(metadata.len()),
            modified_at: modified_seconds(&metadata),
        }
    }

    fn check(path: &Path, bytes: &[u8]) {
        assert_eq!(fs::read(path).unwrap(), bytes);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    async fn download(
        path: &Path,
        replace: Option<Replacement>,
        total: Option<u64>,
        cancelled: bool,
    ) -> TransferOutcome {
        let (_tx, cancel) = watch::channel(cancelled);
        save(
            &mut Cursor::new(NEW),
            path.to_owned(),
            total,
            replace,
            cancel,
            |_| {},
        )
        .await
    }

    #[tokio::test]
    async fn download_creates_then_replaces_only_the_confirmed_version() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("download.dat");
        assert!(matches!(
            download(&path, None, None, false).await,
            TransferOutcome::Completed { .. }
        ));
        check(&path, NEW);
        let stale = approval(&path);
        fs::write(&path, OLD).unwrap();
        for replace in [None, Some(stale)] {
            assert!(matches!(
                download(&path, replace, None, false).await,
                TransferOutcome::Failed { .. }
            ));
            check(&path, OLD);
        }
        let replace = Some(approval(&path));
        assert!(matches!(
            download(&path, replace, Some(NEW.len() as u64), false).await,
            TransferOutcome::Completed { .. }
        ));
        check(&path, NEW);
    }

    #[tokio::test]
    async fn failed_and_cancelled_downloads_preserve_the_original_and_remove_the_part() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("réunion.txt");
        fs::write(&path, OLD).unwrap();
        let replace = Some(approval(&path));
        for expected in [0, NEW.len() as u64 - 1, NEW.len() as u64 + 1] {
            assert!(matches!(
                download(&path, replace, Some(expected), false).await,
                TransferOutcome::Failed { .. }
            ));
            check(&path, OLD);
        }
        assert!(matches!(
            download(&path, replace, None, true).await,
            TransferOutcome::Cancelled { .. }
        ));
        check(&path, OLD);
    }

    #[tokio::test]
    async fn creation_or_modification_during_download_does_not_get_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data");
        for existing in [false, true] {
            let replace = existing.then(|| {
                fs::write(&path, OLD).unwrap();
                approval(&path)
            });
            let (_tx, cancel) = watch::channel(false);
            let (mut producer, mut input) = tokio::io::duplex(1);
            let (result, ()) = tokio::join!(
                save(&mut input, path.clone(), None, replace, cancel, |_| {}),
                async {
                    // Only one byte fits in the pipe. This waits for the copy to start.
                    producer.write_all(NEW).await.unwrap();
                    fs::write(&path, b"another edit").unwrap();
                    producer.shutdown().await.unwrap();
                }
            );
            assert!(
                matches!(result, TransferOutcome::Failed { transferred, .. } if transferred == NEW.len() as u64)
            );
            check(&path, b"another edit");
        }
    }

    #[tokio::test]
    async fn directories_cannot_be_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keep");
        fs::create_dir(&path).unwrap();
        assert!(matches!(
            download(&path, Some(approval(&path)), None, false).await,
            TransferOutcome::Failed { .. }
        ));
        assert!(path.is_dir());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn downloads_preserve_modes_and_never_follow_destination_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("script");
        fs::write(&path, OLD).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
        let link = dir.path().join("link");
        symlink(&path, &link).unwrap();
        assert!(matches!(
            download(&link, Some(approval(&path)), None, false).await,
            TransferOutcome::Failed { .. }
        ));
        assert!(link.is_symlink());
        assert_eq!(fs::read(&path).unwrap(), OLD);
        fs::remove_file(&link).unwrap();
        assert!(matches!(
            download(&path, Some(approval(&path)), None, false).await,
            TransferOutcome::Completed { .. }
        ));
        check(&path, NEW);
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o750
        );
    }
}
