//! Exercise the real SFTP client over a duplex pipe. A peer can reject
//! writes, closes and individual renames that are difficult to fail on disk.
use super::{upload_task, Replacement, TransferOutcome};
use crate::sftp::{ActiveSession, SftpManager};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{Attrs, FileAttributes, Handle, OpenFlags, Status, StatusCode};
use russh_sftp::server::{self, Handler};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{watch, Notify};

const TARGET: &str = "/files/report";
const ORIGINAL: &[u8] = b"saved version";
const PAYLOAD: &[u8] = b"new content here";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fault {
    None,
    Write,
    Close,
    Publish,
    Restore,
    Cleanup,
    Change,
    ChangeAtRename,
    DenyPartCleanup,
    DanglingLink,
    Pipe,
}

#[derive(Default)]
struct Disk {
    files: HashMap<String, Vec<u8>>,
    creates: Vec<(String, OpenFlags)>,
}

#[derive(PartialEq, Eq)]
enum PauseAt {
    Stat,
    Write,
    Backup,
}

struct Pause {
    point: PauseAt,
    entered: Notify,
    resume: Notify,
}

struct Peer {
    disk: Arc<Mutex<Disk>>,
    fault: Fault,
    pause: Option<Arc<Pause>>,
}

impl Peer {
    async fn pause_at(&self, point: PauseAt) {
        if let Some(pause) = &self.pause {
            if pause.point == point {
                pause.entered.notify_one();
                pause.resume.notified().await;
            }
        }
    }
}

fn ok(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: String::new(),
        language_tag: String::new(),
    }
}

impl Handler for Peer {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        let disk = self.disk.lock().unwrap();
        let file = disk.files.get(&path).ok_or(StatusCode::NoSuchFile)?;
        let mut attrs = FileAttributes::empty();
        attrs.size = Some(file.len() as u64);
        attrs.permissions = Some(match self.fault {
            Fault::DanglingLink => 0o120777,
            Fault::Pipe => 0o010600,
            _ => 0o100640,
        });
        attrs.atime = Some(12);
        attrs.mtime = Some(27);
        Ok(Attrs { id, attrs })
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        self.pause_at(PauseAt::Stat).await;
        if self.fault == Fault::DanglingLink {
            return Err(StatusCode::NoSuchFile);
        }
        self.lstat(id, path).await
    }

    async fn open(
        &mut self,
        id: u32,
        filename: String,
        flags: OpenFlags,
        _: FileAttributes,
    ) -> Result<Handle, StatusCode> {
        let mut disk = self.disk.lock().unwrap();
        if !flags.contains(OpenFlags::CREATE) {
            return Err(StatusCode::PermissionDenied);
        }
        disk.creates.push((filename.clone(), flags));
        if flags.contains(OpenFlags::EXCLUDE) && disk.files.contains_key(&filename) {
            return Err(StatusCode::Failure);
        }
        let file = disk.files.entry(filename.clone()).or_default();
        if flags.contains(OpenFlags::TRUNCATE) {
            file.clear();
        }
        Ok(Handle {
            id,
            handle: filename,
        })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, StatusCode> {
        self.pause_at(PauseAt::Write).await;
        if matches!(self.fault, Fault::Write | Fault::DenyPartCleanup) {
            return Err(StatusCode::Failure);
        }
        let mut disk = self.disk.lock().unwrap();
        let file = disk.files.get_mut(&handle).ok_or(StatusCode::NoSuchFile)?;
        assert_eq!(offset, file.len() as u64);
        file.extend(data);
        Ok(ok(id))
    }

    async fn close(&mut self, id: u32, _: String) -> Result<Status, StatusCode> {
        if self.fault == Fault::Close {
            return Err(StatusCode::Failure);
        }
        if self.fault == Fault::Change {
            self.disk
                .lock()
                .unwrap()
                .files
                .insert(TARGET.into(), b"changed".to_vec());
        }
        Ok(ok(id))
    }

    async fn setstat(
        &mut self,
        id: u32,
        _: String,
        attrs: FileAttributes,
    ) -> Result<Status, StatusCode> {
        assert_eq!(attrs.permissions, Some(0o640));
        Ok(ok(id))
    }

    async fn rename(&mut self, id: u32, from: String, to: String) -> Result<Status, StatusCode> {
        let backup = to.ends_with(".backup");
        {
            let mut disk = self.disk.lock().unwrap();
            if self.fault == Fault::ChangeAtRename && from == TARGET {
                disk.files
                    .insert(from.clone(), b"last-moment edit".to_vec());
            }
            if disk.files.contains_key(&to)
                || (to == TARGET
                    && (self.fault == Fault::Restore
                        || (self.fault == Fault::Publish && from.ends_with(".part"))))
            {
                return Err(StatusCode::Failure);
            }
            let file = disk.files.remove(&from).ok_or(StatusCode::NoSuchFile)?;
            disk.files.insert(to, file);
        }
        if backup {
            self.pause_at(PauseAt::Backup).await;
        }
        Ok(ok(id))
    }

    async fn remove(&mut self, id: u32, filename: String) -> Result<Status, StatusCode> {
        if (self.fault == Fault::Cleanup && filename.ends_with(".backup"))
            || (self.fault == Fault::DenyPartCleanup && filename.ends_with(".part"))
        {
            return Err(StatusCode::PermissionDenied);
        }
        self.disk
            .lock()
            .unwrap()
            .files
            .remove(&filename)
            .ok_or(StatusCode::NoSuchFile)?;
        Ok(ok(id))
    }
}

async fn session(fault: Fault, existing: bool) -> (Arc<SftpSession>, Arc<Mutex<Disk>>) {
    session_with_pause(fault, existing, None).await
}

async fn session_with_pause(
    fault: Fault,
    existing: bool,
    pause: Option<Arc<Pause>>,
) -> (Arc<SftpSession>, Arc<Mutex<Disk>>) {
    let disk = Arc::new(Mutex::new(Disk::default()));
    if existing {
        disk.lock()
            .unwrap()
            .files
            .insert(TARGET.into(), ORIGINAL.to_vec());
    }
    let (client, peer) = tokio::io::duplex(256 * 1024);
    let handler = Peer {
        disk: disk.clone(),
        fault,
        pause,
    };
    tokio::spawn(server::run(peer, handler));
    (Arc::new(SftpSession::new(client).await.unwrap()), disk)
}

fn manager_for(client: Arc<SftpSession>) -> SftpManager {
    let manager = SftpManager::default();
    manager.sessions.lock().unwrap().insert(
        "one".into(),
        "host".into(),
        Arc::new(ActiveSession {
            client,
            child: Mutex::new(None),
            embedded: None,
            _connection_config: Default::default(),
        }),
    );
    manager
}

#[tokio::test]
async fn dangling_links_are_name_collisions_for_remote_create_and_rename() {
    let (client, disk) = session(Fault::DanglingLink, true).await;
    let manager = manager_for(client);
    let create = crate::sftp::mkdir(&manager, "one", TARGET).await;
    let rename = crate::sftp::rename(&manager, "one", "/files/old", TARGET).await;
    for result in [create, rename] {
        let error = result.unwrap_err().to_string();
        assert!(error.contains("already exists"), "{error}");
    }
    only(&disk.lock().unwrap(), ORIGINAL);
}

#[tokio::test]
async fn a_named_pipe_is_not_opened_for_download() {
    let (client, _) = session(Fault::Pipe, true).await;
    let manager = manager_for(client);
    let dir = tempfile::tempdir().unwrap();
    let app = dir.path().join("app");
    std::fs::create_dir(&app).unwrap();
    let dest = dir.path().join("copy");
    let result = crate::sftp::sftp_download(
        &manager,
        "one",
        TARGET,
        dest.to_str().unwrap(),
        &app,
        None,
        tauri::ipc::Channel::new(|_| Ok(())),
    )
    .await;
    assert_eq!(result.unwrap_err().category(), "invalid-input");
    assert!(!dest.exists());
}

fn expected() -> Replacement {
    Replacement {
        size: Some(ORIGINAL.len() as u64),
        modified_at: Some(27),
    }
}

async fn upload(
    fault: Fault,
    existing: bool,
    replace: Option<Replacement>,
    cancelled: bool,
    total: u64,
) -> (TransferOutcome, Disk) {
    let (client, disk) = session(fault, existing).await;
    let file = tempfile::NamedTempFile::new().unwrap();
    tokio::fs::write(file.path(), PAYLOAD).await.unwrap();
    let (_tx, cancel) = watch::channel(cancelled);
    let outcome = upload_task(
        client,
        file.path().to_owned(),
        TARGET.into(),
        Some(total),
        replace,
        cancel,
        |_| {},
    )
    .await;
    let drive = std::mem::take(&mut *disk.lock().unwrap());
    (outcome, drive)
}

async fn replace(fault: Fault) -> (TransferOutcome, Disk) {
    upload(fault, true, Some(expected()), false, PAYLOAD.len() as u64).await
}

fn only(disk: &Disk, bytes: &[u8]) {
    assert_eq!(disk.files.len(), 1);
    assert_eq!(disk.files[TARGET], bytes);
}

#[tokio::test]
async fn cancellation_leaves_saved_file_alone() {
    let (outcome, disk) = upload(
        Fault::None,
        true,
        Some(expected()),
        true,
        PAYLOAD.len() as u64,
    )
    .await;
    assert!(matches!(
        outcome,
        TransferOutcome::Cancelled { transferred: 0 }
    ));
    assert!(disk.creates.is_empty());
    only(&disk, ORIGINAL);
}

#[tokio::test]
async fn short_upload_leaves_saved_file_alone() {
    let (outcome, disk) = upload(
        Fault::None,
        true,
        Some(expected()),
        false,
        PAYLOAD.len() as u64 + 10,
    )
    .await;
    assert!(matches!(outcome, TransferOutcome::Failed { .. }));
    only(&disk, ORIGINAL);
}

#[tokio::test]
async fn write_and_close_errors_leave_saved_file_alone() {
    for fault in [Fault::Write, Fault::Close] {
        let (outcome, disk) = replace(fault).await;
        assert!(matches!(outcome, TransferOutcome::Failed { .. }));
        only(&disk, ORIGINAL);
    }
}

#[tokio::test]
async fn rollback_restores_the_original_if_publication_fails() {
    let (outcome, disk) = replace(Fault::Publish).await;
    assert!(matches!(outcome, TransferOutcome::Failed { .. }));
    only(&disk, ORIGINAL);
}

#[tokio::test]
async fn backup_name_is_reported_if_it_cannot_be_restored_or_removed() {
    for fault in [Fault::Restore, Fault::Cleanup] {
        let (outcome, disk) = replace(fault).await;
        let message = match outcome {
            TransferOutcome::Failed { message, .. } if fault == Fault::Restore => message,
            TransferOutcome::CompletedWithWarning { message, .. } if fault == Fault::Cleanup => {
                assert_eq!(disk.files[TARGET], PAYLOAD);
                message
            }
            other => panic!("unexpected result: {other:?}"),
        };
        let (path, content) = disk
            .files
            .iter()
            .find(|(path, _)| path.ends_with(".backup"))
            .unwrap();
        assert!(message.contains(path));
        assert_eq!(content, ORIGINAL);
        assert!(!disk.files.keys().any(|name| name.ends_with(".part")));
    }
}

#[tokio::test]
async fn refuses_unconfirmed_or_stale_replacements_before_opening_a_file() {
    for replace in [
        None,
        Some(Replacement {
            modified_at: Some(28),
            ..expected()
        }),
        Some(Replacement {
            size: Some(88),
            ..expected()
        }),
    ] {
        let (outcome, disk) = upload(Fault::None, true, replace, false, PAYLOAD.len() as u64).await;
        assert!(matches!(outcome, TransferOutcome::Failed { .. }));
        assert!(disk.creates.is_empty());
        only(&disk, ORIGINAL);
    }
}

#[tokio::test]
async fn refuses_to_replace_a_destination_changed_or_created_during_upload() {
    for existing in [false, true] {
        let (outcome, disk) = upload(
            Fault::Change,
            existing,
            existing.then(expected),
            false,
            PAYLOAD.len() as u64,
        )
        .await;
        assert!(matches!(outcome, TransferOutcome::Failed { .. }));
        only(&disk, b"changed");
    }
}

#[tokio::test]
async fn restores_a_file_changed_just_before_the_backup_rename() {
    let (outcome, disk) = replace(Fault::ChangeAtRename).await;
    assert!(matches!(outcome, TransferOutcome::Failed { .. }));
    only(&disk, b"last-moment edit");
}

#[tokio::test]
async fn identifies_temporary_uploads_that_could_not_be_removed() {
    let (outcome, disk) = replace(Fault::DenyPartCleanup).await;
    assert_eq!(disk.files[TARGET], ORIGINAL);
    let part = disk
        .files
        .keys()
        .find(|path| path.ends_with(".part"))
        .unwrap();
    let TransferOutcome::Failed { message, .. } = outcome else {
        panic!("{outcome:?}")
    };
    assert!(message.contains(part), "{message}");
}

#[tokio::test]
async fn both_new_and_confirmed_uploads_use_an_exclusive_sibling() {
    for existing in [false, true] {
        let (outcome, disk) = upload(
            Fault::None,
            existing,
            existing.then(expected),
            false,
            PAYLOAD.len() as u64,
        )
        .await;
        assert!(
            matches!(outcome, TransferOutcome::Completed{transferred} if transferred==PAYLOAD.len() as u64)
        );
        only(&disk, PAYLOAD);
        assert_eq!(disk.creates.len(), 1);
        let (name, flags) = &disk.creates[0];
        assert!(name.starts_with("/files/.luma-") && name.ends_with(".part"));
        assert!(flags.contains(OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE));
        assert!(!flags.contains(OpenFlags::TRUNCATE));
    }
}

#[path = "disconnect_tests.rs"]
mod disconnect;
