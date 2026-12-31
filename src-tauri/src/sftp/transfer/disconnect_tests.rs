use super::*;
use crate::sftp::active::Destination;
use crate::sftp::{sftp_download, sftp_upload, TransferProgress};
use std::time::Duration;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::mpsc;
use tokio::time::timeout;

const LIMIT: Duration = Duration::from_secs(3);

async fn setup(point: PauseAt, fault: Fault) -> (SftpManager, Arc<Pause>, Arc<Mutex<Disk>>) {
    let pause = Arc::new(Pause {
        point,
        entered: Notify::new(),
        resume: Notify::new(),
    });
    let (client, disk) = session_with_pause(fault, true, Some(pause.clone())).await;
    (manager_for(client), pause, disk)
}

fn events() -> (Channel<TransferProgress>, mpsc::UnboundedReceiver<String>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let channel = Channel::new(move |body| {
        let InvokeResponseBody::Json(body) = body else {
            panic!("expected JSON")
        };
        let progress: serde_json::Value = serde_json::from_str(&body).unwrap();
        let _ = tx.send(progress["state"].as_str().unwrap().to_owned());
        Ok(())
    });
    (channel, rx)
}

async fn disconnect_at(point: PauseAt, fault: Fault, state: &str, bytes: &[u8]) {
    let (manager, pause, disk) = setup(point, fault).await;
    let file = tempfile::NamedTempFile::new().unwrap();
    tokio::fs::write(file.path(), PAYLOAD).await.unwrap();
    let (channel, mut rx) = events();
    sftp_upload(
        &manager,
        "one",
        file.path().to_str().unwrap(),
        TARGET,
        Some(expected()),
        channel,
    )
    .await
    .unwrap();
    timeout(LIMIT, pause.entered.notified()).await.unwrap();
    // Disconnect during a real protocol request and check that new commands
    // are rejected immediately, even while the transfer is cleaning up.
    let close = manager.disconnect("one");
    // The pause makes this polling check deterministic without a wall-clock delay.
    tokio::pin!(close);
    let closed_early = tokio::select! {
        biased;
        result = &mut close => {result.unwrap(); true}
        _ = tokio::task::yield_now() => false
    };
    assert!(manager.client("one").is_err());
    pause.resume.notify_one();
    if !closed_early {
        timeout(LIMIT, &mut close).await.unwrap().unwrap();
    }
    let states = timeout(LIMIT, async {
        let mut states = vec![];
        while let Some(state) = rx.recv().await {
            states.push(state);
        }
        states
    })
    .await
    .unwrap();
    let drive = disk.lock().unwrap();
    assert_eq!(
        drive.files.get(TARGET).map(Vec::as_slice),
        Some(bytes),
        "states = {states:?}, remaining = {:?}",
        drive.files.keys()
    );
    only(&drive, bytes);
    assert!(!closed_early);
    assert!(manager.transfers.lock().unwrap().is_empty());
    assert_eq!(states.first().unwrap(), "running");
    assert_eq!(states.last().unwrap(), state);
    assert_eq!(states.iter().filter(|s| *s != "running").count(), 1);
}

#[tokio::test]
async fn disconnect_during_write_removes_the_staged_copy() {
    disconnect_at(PauseAt::Write, Fault::None, "cancelled", ORIGINAL).await;
}

#[tokio::test]
async fn disconnect_after_backup_waits_for_publication() {
    disconnect_at(PauseAt::Backup, Fault::None, "completed", PAYLOAD).await;
}

#[tokio::test]
async fn disconnect_after_backup_waits_for_rollback() {
    disconnect_at(PauseAt::Backup, Fault::Publish, "failed", ORIGINAL).await;
}

#[tokio::test]
async fn no_download_can_register_after_its_session_was_removed() {
    let (manager, pause, _disk) = setup(PauseAt::Stat, Fault::None).await;
    let dir = tempfile::tempdir().unwrap();
    let destination = dir.path().join("report");
    let app_data = dir.path().join("luma");
    std::fs::create_dir(&app_data).unwrap();
    let (channel, mut rx) = events();
    let download = sftp_download(
        &manager,
        "one",
        TARGET,
        destination.to_str().unwrap(),
        &app_data,
        None,
        channel,
    );
    tokio::pin!(download);
    tokio::select! {
        result = &mut download => panic!("{result:?}"),
        reached = timeout(LIMIT, pause.entered.notified()) => reached.unwrap()
    }
    let _old_session = manager.sessions.lock().unwrap().remove("one").unwrap();
    pause.resume.notify_one();
    let result = timeout(LIMIT, download).await.unwrap();
    assert!(
        result.is_err(),
        "transfer registered after session removal: {result:?}"
    );
    assert!(rx.try_recv().is_err());
    assert!(manager.transfers.lock().unwrap().is_empty());
    assert!(!destination.exists());
}

#[tokio::test]
async fn another_upload_cannot_reserve_the_same_destination_mid_commit() {
    let (manager, pause, disk) = setup(PauseAt::Backup, Fault::None).await;
    let file = tempfile::NamedTempFile::new().unwrap();
    tokio::fs::write(file.path(), PAYLOAD).await.unwrap();
    let path = file.path().to_str().unwrap();
    let (channel, mut rx) = events();
    sftp_upload(&manager, "one", path, TARGET, Some(expected()), channel)
        .await
        .unwrap();
    timeout(LIMIT, pause.entered.notified()).await.unwrap();
    let other = sftp_upload(&manager, "one", path, TARGET, None, events().0).await;
    pause.resume.notify_one();
    assert!(other.is_err(), "second request returned {other:?}");
    timeout(LIMIT, async { while rx.recv().await.is_some() {} })
        .await
        .unwrap();
    only(&disk.lock().unwrap(), PAYLOAD);
}

fn remote(host_id: &str) -> Destination {
    Destination::Remote {
        host_id: host_id.to_owned(),
        path: TARGET.to_owned(),
    }
}

fn add_session(manager: &SftpManager, id: &str, host: &str) {
    let mut sessions = manager.sessions.lock().unwrap();
    let connection = sessions.get("one").unwrap().clone();
    sessions.insert(id.into(), host.into(), connection);
}

#[tokio::test]
async fn local_targets_are_shared_but_remote_targets_are_scoped_to_the_host() {
    let (manager, _, _) = setup(PauseAt::Stat, Fault::None).await;
    add_session(&manager, "two", "host");
    add_session(&manager, "other", "different");
    let download = manager
        .register_transfer("one", |_| Destination::Local(TARGET.into()))
        .unwrap();
    let upload = manager.register_transfer("one", remote).unwrap();
    assert!(manager
        .register_transfer("other", |_| Destination::Local(TARGET.into()))
        .is_err());
    assert!(manager.register_transfer("two", remote).is_err());
    let independent = manager.register_transfer("other", remote).unwrap();
    manager.cancel_transfer(&upload.id).unwrap();
    assert!(*upload.cancel.borrow());
    assert!(!*download.cancel.borrow() && !*independent.cancel.borrow());
    assert!(manager.register_transfer("two", remote).is_err());
    drop(upload);
    assert!(manager.register_transfer("two", remote).is_ok());
}

#[tokio::test]
async fn stalled_cleanup_has_one_deadline_and_does_not_cancel_other_sessions() {
    let (manager, _, _) = setup(PauseAt::Stat, Fault::None).await;
    add_session(&manager, "other", "different");
    let first = manager.register_transfer("one", remote).unwrap();
    let second = manager
        .register_transfer("one", |_| Destination::Local(TARGET.into()))
        .unwrap();
    let other = manager.register_transfer("other", remote).unwrap();
    timeout(
        LIMIT,
        manager.stop_transfers(Some("one"), Duration::from_millis(1)),
    )
    .await
    .unwrap();
    assert!(*first.cancel.borrow() && *second.cancel.borrow());
    assert!(!*other.cancel.borrow());
    drop((first, second, other));
    assert!(manager.transfers.lock().unwrap().is_empty());
}

#[tokio::test]
async fn shutdown_closes_admission_then_waits_for_all_workers_without_holding_locks() {
    let (manager, _, _) = setup(PauseAt::Stat, Fault::None).await;
    add_session(&manager, "other", "different");
    let mut one = manager.register_transfer("one", remote).unwrap();
    let mut other = manager.register_transfer("other", remote).unwrap();
    let shutdown = manager.kill_all();
    tokio::pin!(shutdown);
    tokio::select! {
        _ = &mut shutdown => panic!("did not wait for either worker"),
        _ = async {
            one.cancel.changed().await.unwrap();
            other.cancel.changed().await.unwrap();
        } => {}
    }
    assert!(manager.list().is_empty());
    assert!(manager.register_transfer("one", remote).is_err());
    drop(one);
    assert_eq!(manager.transfers.lock().unwrap().len(), 1);
    drop(other);
    timeout(LIMIT, shutdown).await.unwrap();
    assert!(manager.transfers.lock().unwrap().is_empty());
}
