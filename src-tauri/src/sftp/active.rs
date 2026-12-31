use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;

use super::SftpManager;
use crate::errors::{LumaError, Result};

#[derive(PartialEq, Eq)]
pub(super) enum Destination {
    Local(PathBuf),
    Remote { host_id: String, path: String },
}

pub(super) struct ActiveTransfer {
    session_id: String,
    destination: Destination,
    cancel: watch::Sender<bool>,
}

pub(super) type Transfers = Arc<Mutex<HashMap<String, ActiveTransfer>>>;

/// Lives through the last rename, cleanup and terminal notification, even
/// after the copy loop has dropped its own cancellation receiver.
pub(super) struct Registration {
    pub id: String,
    pub cancel: watch::Receiver<bool>,
    transfers: Transfers,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.transfers.lock().unwrap().remove(&self.id);
    }
}

impl SftpManager {
    pub(super) fn register_transfer(
        &self,
        session_id: &str,
        destination: impl FnOnce(&str) -> Destination,
    ) -> Result<Registration> {
        // The session can disappear while we await source metadata. Check
        // again and hold this lock until disconnect can see our transfer.
        let sessions = self.sessions.lock().unwrap();
        let session = sessions
            .entries
            .get(session_id)
            .ok_or_else(|| LumaError::InvalidInput("unknown SFTP session".into()))?;
        let destination = destination(&session.host_id);
        let mut transfers = self.transfers.lock().unwrap();
        if transfers
            .values()
            .any(|active| active.destination == destination)
        {
            return Err(LumaError::SftpFailed(
                "another transfer is already writing this destination".into(),
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (cancel, receiver) = watch::channel(false);
        transfers.insert(
            id.clone(),
            ActiveTransfer {
                session_id: session_id.to_owned(),
                destination,
                cancel,
            },
        );
        Ok(Registration {
            id,
            cancel: receiver,
            transfers: self.transfers.clone(),
        })
    }

    pub fn cancel_transfer(&self, transfer_id: &str) -> Result<()> {
        super::validate_identifier(transfer_id, "transferId")?;
        let transfers = self.transfers.lock().unwrap();
        let transfer = transfers
            .get(transfer_id)
            .ok_or_else(|| LumaError::InvalidInput("unknown transfer".into()))?;
        let _ = transfer.cancel.send(true);
        Ok(())
    }

    pub(super) async fn stop_transfers(&self, session_id: Option<&str>, grace: Duration) {
        // Signal all the affected workers first, then wait without holding
        // either mutex. A slow server gets one shared deadline, not one per file.
        let signals: Vec<_> = self
            .transfers
            .lock()
            .unwrap()
            .values()
            .filter(|t| session_id.is_none_or(|id| t.session_id == id))
            .map(|t| {
                let _ = t.cancel.send(true);
                t.cancel.clone()
            })
            .collect();
        let cleanup = async {
            for signal in signals {
                signal.closed().await;
            }
        };
        if tokio::time::timeout(grace, cleanup).await.is_err() {
            tracing::warn!("timed out waiting for SFTP transfers to finish cleanup");
        }
    }
}
