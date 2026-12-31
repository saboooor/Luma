use std::path::PathBuf;
use std::sync::Arc;

use russh_sftp::client::{error::Error, SftpSession};
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use tokio::sync::watch;

use super::{check_destination, copy_stream, Replacement, TransferOutcome};
use crate::sftp::validate_remote_path;

fn sibling(path: &str, extension: &str) -> Result<String, String> {
    let (directory, name) = path.split_at(path.rfind('/').map_or(0, |index| index + 1));
    if matches!(name, "" | "." | "..") {
        return Err("upload destination must be a file path".into());
    }
    let candidate = format!("{directory}.luma-{}.{extension}", uuid::Uuid::new_v4());
    validate_remote_path(&candidate).map_err(|e| e.to_string())
}

async fn verify(
    client: &SftpSession,
    path: &str,
    replace: Option<Replacement>,
) -> Result<Option<u32>, String> {
    let current = match client.symlink_metadata(path).await {
        Ok(attrs) if attrs.file_type().is_file() => Some(attrs),
        Ok(_) => return Err("only an existing regular file can be replaced".into()),
        Err(Error::Status(status)) if status.status_code == StatusCode::NoSuchFile => None,
        Err(error) => return Err(format!("could not inspect upload destination: {error}")),
    };
    let snapshot = current.as_ref().map(|attrs| Replacement {
        size: attrs.size,
        modified_at: attrs.mtime.map(i64::from),
    });
    check_destination(replace, snapshot).map_err(|e| e.to_string())?;
    Ok(current
        .and_then(|attrs| attrs.permissions)
        .map(|mode| mode & 0o777))
}

pub(super) async fn upload_task(
    client: Arc<SftpSession>,
    local_path: PathBuf,
    remote_path: String,
    total: Option<u64>,
    replace: Option<Replacement>,
    cancel: watch::Receiver<bool>,
    on_progress: impl FnMut(u64),
) -> TransferOutcome {
    let failed = |message| TransferOutcome::Failed {
        transferred: 0,
        message,
    };
    let part = match sibling(&remote_path, "part") {
        Ok(path) => path,
        Err(message) => return failed(message),
    };
    if *cancel.borrow() {
        return TransferOutcome::Cancelled { transferred: 0 };
    }
    if let Err(message) = verify(&client, &remote_path, replace).await {
        return failed(message);
    }
    let mut source = match tokio::fs::File::open(local_path).await {
        Ok(file) => file,
        Err(error) => return failed(format!("could not open upload source: {error}")),
    };

    let mut attrs = FileAttributes::empty();
    if replace.is_some() {
        // Do not expose the partial copy with broader permissions than the original.
        attrs.permissions = Some(0o600);
    }
    let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
    let mut destination = match client
        .open_with_flags_and_attributes(&part, flags, attrs)
        .await
    {
        Ok(file) => file,
        Err(error) => return failed(format!("could not create temporary upload: {error}")),
    };

    let result = copy_stream(
        &mut source,
        &mut destination,
        total,
        cancel.clone(),
        on_progress,
    )
    .await;
    drop(destination);
    let outcome = match result {
        Ok(transferred) => {
            publish(&client, &part, &remote_path, replace, transferred, &cancel).await
        }
        Err(error) => error.outcome("upload"),
    };
    if matches!(
        outcome,
        TransferOutcome::Failed { .. } | TransferOutcome::Cancelled { .. }
    ) {
        // This name was exclusively created by this transfer. A lost connection
        // can leave the part on the server, but it must not delete the target.
        if let Err(error) = client.remove_file(&part).await {
            if !matches!(&error, Error::Status(status) if status.status_code == StatusCode::NoSuchFile)
            {
                let (transferred, message) = match outcome {
                    TransferOutcome::Failed {
                        transferred,
                        message,
                    } => (transferred, message),
                    TransferOutcome::Cancelled { transferred } => {
                        (transferred, "upload cancelled".into())
                    }
                    _ => unreachable!(),
                };
                return TransferOutcome::Failed {
                    transferred,
                    message: format!(
                        "{message}. Could not remove temporary upload {part}: {error}"
                    ),
                };
            }
        }
    }
    outcome
}

async fn rollback(client: &SftpSession, backup: &str, target: &str, message: String) -> String {
    match client.rename(backup, target).await {
        Ok(()) => message,
        Err(error) => {
            format!("{message}. Restore failed ({error}). Check {backup} for the original")
        }
    }
}

async fn publish(
    client: &SftpSession,
    part: &str,
    target: &str,
    replace: Option<Replacement>,
    transferred: u64,
    cancel: &watch::Receiver<bool>,
) -> TransferOutcome {
    let failed = |message| TransferOutcome::Failed {
        transferred,
        message,
    };
    let mode = match verify(client, target, replace).await {
        Ok(mode) => mode,
        Err(message) => return failed(message),
    };
    if let Some(mode) = mode {
        let mut attrs = FileAttributes::empty();
        attrs.permissions = Some(mode);
        if let Err(error) = client.set_metadata(part, attrs).await {
            return failed(format!(
                "could not preserve destination permissions: {error}"
            ));
        }
    }

    // Once the first rename starts, finish the commit or rollback even if the
    // user cancels. SFTP v3 rename requires a vacant destination.
    if *cancel.borrow() {
        return TransferOutcome::Cancelled { transferred };
    }
    let backup = if replace.is_some() {
        let backup = match sibling(target, "backup") {
            Ok(path) => path,
            Err(message) => return failed(message),
        };
        if let Err(error) = client.rename(target, &backup).await {
            return failed(format!(
                "could not back up destination: {error}. If missing, check {backup}"
            ));
        }
        // The last inspection and the rename are separate requests. Confirm
        // the server moved the file we were allowed to replace.
        if let Err(message) = verify(client, &backup, replace).await {
            return failed(rollback(client, &backup, target, message).await);
        }
        Some(backup)
    } else {
        None
    };

    if let Err(error) = client.rename(part, target).await {
        let message = format!("could not finish upload: {error}");
        return failed(match backup {
            Some(backup) => rollback(client, &backup, target, message).await,
            None => message,
        });
    }

    if let Some(backup) = backup {
        if let Err(error) = client.remove_file(&backup).await {
            return TransferOutcome::CompletedWithWarning {
                transferred,
                message: format!(
                    "uploaded successfully. Could not delete backup {backup}: {error}"
                ),
            };
        }
    }
    TransferOutcome::Completed { transferred }
}
