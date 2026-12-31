use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;

use super::active::Destination;
use super::local::{reject_app_data_path, validate_local_path, validated_creation_path};
use super::{remote_error, validate_remote_path, SftpManager};
use crate::errors::{LumaError, Result};
use download::download_task;
use upload::upload_task;

mod download;
#[cfg(test)]
mod protocol_tests;
mod upload;

/// The copy the person agreed to replace in the destination listing.
/// An absent approval always means create a new file.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Replacement {
    size: Option<u64>,
    modified_at: Option<i64>,
}

fn check_destination(
    expected: Option<Replacement>,
    current: Option<Replacement>,
) -> io::Result<()> {
    if expected == current {
        return Ok(());
    }
    if expected.is_none() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "the destination already exists. Refresh and confirm replacement",
        ));
    }
    Err(io::Error::other(
        "the destination changed. Refresh before replacing it",
    ))
}

const TRANSFER_CHUNK_BYTES: usize = 256 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const PROGRESS_BYTE_INTERVAL: u64 = 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransferStartResponse {
    pub transfer_id: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub transfer_id: String,
    pub transferred: u64,
    pub total: Option<u64>,
    pub state: String,
    pub error_message: Option<String>,
}

pub async fn sftp_upload(
    manager: &SftpManager,
    session_id: &str,
    local_path: &str,
    remote_path: &str,
    replace: Option<Replacement>,
    on_progress: Channel<TransferProgress>,
) -> Result<TransferStartResponse> {
    let client = manager.client(session_id)?;
    let local_path = validate_local_path(local_path)?;
    let remote_path = validate_remote_path(remote_path)?;
    let metadata = tokio::fs::metadata(&local_path).await.map_err(|error| {
        LumaError::SftpFailed(format!("could not inspect upload source: {error}"))
    })?;
    if !metadata.is_file() {
        return Err(LumaError::InvalidInput(
            "upload source must be a local file".into(),
        ));
    }
    let total = Some(metadata.len());
    let registration = manager.register_transfer(session_id, |host_id| Destination::Remote {
        host_id: host_id.to_owned(),
        path: remote_path.clone(),
    })?;
    let transfer_id = registration.id.clone();
    emit_progress(&on_progress, &transfer_id, 0, total, "running", None);
    tokio::spawn(async move {
        let outcome = upload_task(
            client,
            local_path,
            remote_path,
            total,
            replace,
            registration.cancel.clone(),
            |transferred| {
                emit_progress(
                    &on_progress,
                    &registration.id,
                    transferred,
                    total,
                    "running",
                    None,
                );
            },
        )
        .await;
        emit_terminal(&on_progress, &registration.id, total, outcome);
    });

    Ok(TransferStartResponse { transfer_id })
}

pub async fn sftp_download(
    manager: &SftpManager,
    session_id: &str,
    remote_path: &str,
    local_path: &str,
    app_data_dir: &Path,
    replace: Option<Replacement>,
    on_progress: Channel<TransferProgress>,
) -> Result<TransferStartResponse> {
    let client = manager.client(session_id)?;
    let remote_path = validate_remote_path(remote_path)?;
    let local_path = validated_creation_path(local_path)?;
    reject_app_data_path(&local_path, app_data_dir)?;
    // SFTP opens follow symlinks. Count the bytes in the target file.
    let remote_metadata = client
        .metadata(remote_path.clone())
        .await
        .map_err(remote_error)?;
    // Some servers omit type bits. Keep supporting those, but never try
    // opening a known pipe or device as a regular file.
    let type_known = remote_metadata
        .permissions
        .is_some_and(|mode| mode & 0o170000 != 0);
    if type_known && !remote_metadata.file_type().is_file() {
        return Err(LumaError::InvalidInput(
            "download source must be a regular remote file".into(),
        ));
    }
    let total = remote_metadata.size;
    let registration =
        manager.register_transfer(session_id, |_| Destination::Local(local_path.clone()))?;
    let transfer_id = registration.id.clone();
    emit_progress(&on_progress, &transfer_id, 0, total, "running", None);
    tokio::spawn(async move {
        let outcome = download_task(
            client,
            remote_path,
            local_path,
            total,
            replace,
            registration.cancel.clone(),
            |transferred| {
                emit_progress(
                    &on_progress,
                    &registration.id,
                    transferred,
                    total,
                    "running",
                    None,
                );
            },
        )
        .await;
        emit_terminal(&on_progress, &registration.id, total, outcome);
    });

    Ok(TransferStartResponse { transfer_id })
}

#[derive(Debug)]
enum TransferOutcome {
    Completed { transferred: u64 },
    CompletedWithWarning { transferred: u64, message: String },
    Failed { transferred: u64, message: String },
    Cancelled { transferred: u64 },
}

fn emit_terminal(
    channel: &Channel<TransferProgress>,
    transfer_id: &str,
    total: Option<u64>,
    outcome: TransferOutcome,
) {
    match outcome {
        TransferOutcome::Completed { transferred } => {
            emit_progress(channel, transfer_id, transferred, total, "completed", None)
        }
        TransferOutcome::CompletedWithWarning {
            transferred,
            message,
        } => emit_progress(
            channel,
            transfer_id,
            transferred,
            total,
            "completed",
            Some(message),
        ),
        TransferOutcome::Failed {
            transferred,
            message,
        } => emit_progress(
            channel,
            transfer_id,
            transferred,
            total,
            "failed",
            Some(message),
        ),
        TransferOutcome::Cancelled { transferred } => {
            emit_progress(channel, transfer_id, transferred, total, "cancelled", None)
        }
    }
}

fn emit_progress(
    channel: &Channel<TransferProgress>,
    transfer_id: &str,
    transferred: u64,
    total: Option<u64>,
    state: &str,
    error_message: Option<String>,
) {
    let _ = channel.send(TransferProgress {
        transfer_id: transfer_id.to_string(),
        transferred,
        total,
        state: state.to_string(),
        error_message,
    });
}

#[derive(Debug)]
enum CopyFailure {
    Cancelled { transferred: u64 },
    Io { transferred: u64, error: io::Error },
}

impl CopyFailure {
    fn outcome(self, operation: &str) -> TransferOutcome {
        match self {
            Self::Cancelled { transferred } => TransferOutcome::Cancelled { transferred },
            Self::Io { transferred, error } => TransferOutcome::Failed {
                transferred,
                message: format!("{operation} failed: {error}"),
            },
        }
    }
}

// A disconnected owner cancels the transfer too. A watch update that keeps
// the value false must never discard a read or skip a flush.
async fn copy_io<T>(
    cancel: &mut watch::Receiver<bool>,
    transferred: u64,
    operation: impl std::future::Future<Output = io::Result<T>>,
) -> std::result::Result<T, CopyFailure> {
    tokio::select! {
        biased;
        _ = cancel.wait_for(|cancelled| *cancelled) => Err(CopyFailure::Cancelled { transferred }),
        result = operation => result.map_err(|error| CopyFailure::Io { transferred, error }),
    }
}

async fn copy_stream<R, W>(
    reader: &mut R,
    writer: &mut W,
    total: Option<u64>,
    mut cancel: watch::Receiver<bool>,
    mut on_progress: impl FnMut(u64),
) -> std::result::Result<u64, CopyFailure>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buffer = vec![0_u8; TRANSFER_CHUNK_BYTES];
    let mut transferred = 0_u64;
    let mut gate = ProgressGate::new(Instant::now());

    loop {
        let read = copy_io(&mut cancel, transferred, reader.read(&mut buffer)).await?;
        if let Some(expected) = total {
            if read == 0 && transferred < expected {
                return Err(CopyFailure::Io {
                    transferred,
                    error: io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!("source ended at {transferred} bytes, expected {expected}"),
                    ),
                });
            }
            if read as u64 > expected - transferred {
                return Err(CopyFailure::Io {
                    transferred,
                    error: io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("source grew beyond the expected {expected} bytes"),
                    ),
                });
            }
        }
        if read == 0 {
            break;
        }

        let mut remaining = &buffer[..read];
        while !remaining.is_empty() {
            let written = copy_io(&mut cancel, transferred, writer.write(remaining)).await?;
            if written == 0 {
                return Err(CopyFailure::Io {
                    transferred,
                    error: io::ErrorKind::WriteZero.into(),
                });
            }
            remaining = &remaining[written..];
            transferred += written as u64;
            let now = Instant::now();
            if gate.should_emit(transferred, now) {
                on_progress(transferred);
            }
        }
    }

    copy_io(&mut cancel, transferred, writer.flush()).await?;
    copy_io(&mut cancel, transferred, writer.shutdown()).await?;
    Ok(transferred)
}

#[derive(Debug)]
struct ProgressGate {
    last_emitted_at: Instant,
    last_emitted_bytes: u64,
}

impl ProgressGate {
    fn new(now: Instant) -> Self {
        Self {
            last_emitted_at: now,
            last_emitted_bytes: 0,
        }
    }

    fn should_emit(&mut self, transferred: u64, now: Instant) -> bool {
        if now.duration_since(self.last_emitted_at) >= PROGRESS_INTERVAL
            || transferred.saturating_sub(self.last_emitted_bytes) >= PROGRESS_BYTE_INTERVAL
        {
            self.last_emitted_at = now;
            self.last_emitted_bytes = transferred;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::sync::{Arc, Mutex};

    use super::*;

    #[tokio::test]
    async fn copy_stream_uses_bounded_chunks_and_preserves_bytes() {
        let input = vec![42_u8; TRANSFER_CHUNK_BYTES * 2 + 17];
        let mut reader = Cursor::new(input.clone());
        let mut writer = Cursor::new(Vec::new());
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let progress = Arc::new(Mutex::new(Vec::new()));
        let progress_for_copy = Arc::clone(&progress);

        let transferred = copy_stream(
            &mut reader,
            &mut writer,
            Some(input.len() as u64),
            cancel_rx,
            move |bytes| progress_for_copy.lock().unwrap().push(bytes),
        )
        .await
        .unwrap();

        assert_eq!(transferred, input.len() as u64);
        assert_eq!(writer.into_inner(), input);
        assert!(progress.lock().unwrap().len() <= 2);
    }

    #[test]
    fn progress_gate_throttles_by_time_or_bytes() {
        let start = Instant::now();
        let mut gate = ProgressGate::new(start);
        assert!(!gate.should_emit(TRANSFER_CHUNK_BYTES as u64, start));
        assert!(gate.should_emit(PROGRESS_BYTE_INTERVAL, start));
        assert!(!gate.should_emit(
            PROGRESS_BYTE_INTERVAL + 1,
            start + Duration::from_millis(99)
        ));
        assert!(gate.should_emit(
            PROGRESS_BYTE_INTERVAL + 2,
            start + Duration::from_millis(100)
        ));
    }

    #[tokio::test]
    async fn copy_stream_cancels_before_reading_more_chunks() {
        let input = vec![7_u8; TRANSFER_CHUNK_BYTES * 2];
        let mut reader = Cursor::new(input);
        let mut writer = Cursor::new(Vec::new());
        let (cancel_tx, cancel_rx) = watch::channel(false);
        cancel_tx.send(true).unwrap();

        let error = copy_stream(&mut reader, &mut writer, None, cancel_rx, |_| {})
            .await
            .unwrap_err();
        assert!(matches!(error, CopyFailure::Cancelled { transferred: 0 }));
        assert!(writer.into_inner().is_empty());
    }

    #[tokio::test]
    async fn a_short_read_cannot_commit_an_incomplete_file() {
        let (_tx, cancel) = watch::channel(false);
        let mut source = Cursor::new(vec![1; TRANSFER_CHUNK_BYTES + 11]);
        let expected = source.get_ref().len() as u64 + 5;
        let result = copy_stream(
            &mut source,
            &mut tokio::io::sink(),
            Some(expected),
            cancel,
            |_| {},
        )
        .await;
        assert!(matches!(result, Err(CopyFailure::Io {transferred, error})
            if transferred == expected - 5 && error.kind() == io::ErrorKind::UnexpectedEof));
    }

    #[tokio::test]
    async fn a_growing_source_cannot_write_past_the_announced_length() {
        for expected in [
            0,
            1,
            TRANSFER_CHUNK_BYTES as u64,
            TRANSFER_CHUNK_BYTES as u64 + 1,
        ] {
            let (_tx, cancel) = watch::channel(false);
            let mut source = Cursor::new(vec![1; expected as usize + 3]);
            let mut output = Vec::new();
            let result =
                copy_stream(&mut source, &mut output, Some(expected), cancel, |_| {}).await;
            assert!(matches!(result, Err(CopyFailure::Io { error, .. })
                if error.kind() == io::ErrorKind::InvalidData));
            assert!(output.len() as u64 <= expected);
        }
    }

    #[tokio::test]
    async fn unknown_lengths_and_empty_inputs_are_valid() {
        for (length, expected) in [(0, Some(0)), (0, None), (345_678, None)] {
            let (_tx, cancel) = watch::channel(false);
            let mut source = Cursor::new(vec![1; length]);
            let mut output = Vec::new();
            let result = copy_stream(&mut source, &mut output, expected, cancel, |_| {}).await;
            assert_eq!(result.unwrap(), length as u64);
            assert_eq!(output, *source.get_ref());
        }
    }

    #[tokio::test]
    async fn cancellation_after_a_partial_write_reports_accepted_bytes() {
        let (tx, cancel) = watch::channel(false);
        let (mut observer, mut writer) = tokio::io::duplex(7);
        let mut source = Cursor::new(vec![3; 100]);
        let (result, ()) = tokio::join!(
            copy_stream(&mut source, &mut writer, None, cancel, |_| {}),
            async {
                let mut prefix = [0; 7];
                observer.read_exact(&mut prefix).await.unwrap();
                assert_eq!(prefix, [3; 7]);
                tx.send(true).unwrap();
            }
        );
        assert!(matches!(
            result,
            Err(CopyFailure::Cancelled { transferred: 7 })
        ));
    }

    #[tokio::test]
    async fn a_closed_cancel_channel_stops_without_spinning() {
        let (tx, cancel) = watch::channel(false);
        drop(tx);
        let mut output = Vec::new();
        let result =
            copy_stream(&mut Cursor::new(b"keep"), &mut output, None, cancel, |_| {}).await;
        assert!(matches!(
            result,
            Err(CopyFailure::Cancelled { transferred: 0 })
        ));
        assert!(output.is_empty());
    }

    #[tokio::test]
    async fn a_false_update_during_read_does_not_discard_the_buffer() {
        let (tx, cancel) = watch::channel(false);
        let (mut producer, mut source) = tokio::io::duplex(64);
        let mut output = Vec::new();
        let (result, ()) = tokio::join!(
            copy_stream(&mut source, &mut output, Some(4), cancel, |_| {}),
            async {
                producer.write_all(b"keep").await.unwrap();
                tx.send(false).unwrap();
                producer.shutdown().await.unwrap();
            }
        );
        assert_eq!(result.unwrap(), 4);
        assert_eq!(output, b"keep");
    }

    #[tokio::test]
    async fn stalled_writer_does_not_report_a_successful_transfer() {
        let (_tx, cancel) = watch::channel(false);
        let mut destination = [0_u8; 2];
        let result = copy_stream(
            &mut Cursor::new(b"four"),
            &mut Cursor::new(&mut destination[..]),
            Some(4),
            cancel,
            |_| {},
        )
        .await;
        assert!(
            matches!(result, Err(CopyFailure::Io { transferred: 2, error })
            if error.kind() == io::ErrorKind::WriteZero)
        );
        assert_eq!(&destination, b"fo");
    }
}
