use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};

use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};

use crate::errors::{LumaError, Result};

const MAX_INPUT_BYTES: usize = 1024 * 1024;
const READ_BUFFER_BYTES: usize = 64 * 1024;

/// A shell command fully resolved by the backend (from a detected shell or a
/// stored profile). The frontend never passes raw executable paths to spawn.
pub struct ResolvedShell {
    pub path: String,
    pub args: Vec<String>,
    pub working_directory: Option<String>,
    pub environment: HashMap<String, String>,
}

struct PtySession {
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, Arc<PtySession>>>>,
}

fn drain_output(mut reader: impl Read, mut on_data: impl FnMut(&[u8])) {
    let mut buf = vec![0u8; READ_BUFFER_BYTES];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => on_data(&buf[..n]),
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            // A closed PTY can report EIO instead of EOF on Unix.
            Err(_) => break,
        }
    }
}

impl PtyManager {
    /// Spawn a shell attached to a new PTY. Output bytes are delivered on a
    /// dedicated reader thread through `on_data`; `on_exit` fires once with
    /// the exit code after the process ends and the session is cleaned up.
    pub fn spawn(
        &self,
        shell: ResolvedShell,
        cols: u16,
        rows: u16,
        on_data: impl FnMut(&[u8]) + Send + 'static,
        on_exit: impl FnOnce(Option<u32>) + Send + 'static,
    ) -> Result<String> {
        if shell.path.trim().is_empty() {
            return Err(LumaError::InvalidInput("shell path is empty".into()));
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.clamp(2, 500),
                cols: cols.clamp(2, 1000),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| LumaError::Pty(format!("failed to open pty: {e}")))?;

        let mut cmd = CommandBuilder::new(&shell.path);
        cmd.args(&shell.args);

        let cwd = match &shell.working_directory {
            Some(dir) => {
                let path = PathBuf::from(dir);
                if !path.is_dir() {
                    return Err(LumaError::InvalidInput(format!(
                        "working directory does not exist: {dir}"
                    )));
                }
                path
            }
            None => home_dir().unwrap_or_else(|| PathBuf::from(".")),
        };
        cmd.cwd(cwd);

        #[cfg(not(windows))]
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Luma");
        for (key, value) in &shell.environment {
            cmd.env(key, value);
        }

        // Reserve the pipes and both workers before launching anything. If
        // either thread cannot start there is no child to orphan or reap.
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| LumaError::Pty(format!("failed to open pty reader: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| LumaError::Pty(format!("failed to open pty writer: {e}")))?;

        let id = uuid::Uuid::new_v4().to_string();
        let (child_tx, child_rx) = mpsc::channel::<Box<dyn Child + Send + Sync>>();
        let (exit_tx, exit_rx) = mpsc::channel();
        let sessions = Arc::clone(&self.sessions);
        let wait_id = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-wait-{wait_id}"))
            .spawn(move || {
                let Ok(mut child) = child_rx.recv() else {
                    // Launch failed. Dropping exit_tx cancels the exit callback.
                    return;
                };
                let code = child.wait().ok().map(|status| status.exit_code());
                // On Windows, closing ConPTY lets the reader finish. Drop it
                // outside the map lock so other sessions stay responsive.
                let finished = sessions.lock().unwrap().remove(&wait_id);
                drop(finished);
                let _ = exit_tx.send(code);
                tracing::info!("pty session {wait_id} exited with code {code:?}");
            })
            .map_err(|e| LumaError::Pty(format!("failed to start wait thread: {e}")))?;

        // Keep the reader parked until launch succeeds. Closing an unused
        // writer can itself echo bytes into the PTY on Unix.
        let (reader_tx, reader_rx) = mpsc::channel();
        std::thread::Builder::new()
            .name(format!("pty-reader-{id}"))
            .spawn(move || {
                let Ok(reader) = reader_rx.recv() else { return };
                drain_output(reader, on_data);
                if let Ok(code) = exit_rx.recv() {
                    on_exit(code);
                }
            })
            .map_err(|e| LumaError::Pty(format!("failed to start reader thread: {e}")))?;

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| LumaError::Pty(format!("failed to spawn shell: {e}")))?;
        drop(pair.slave);

        let session = Arc::new(PtySession {
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            killer: Mutex::new(child.clone_killer()),
        });
        self.sessions.lock().unwrap().insert(id.clone(), session);
        if let Err(mpsc::SendError(mut child)) = child_tx.send(child) {
            let _ = self.kill(&id);
            let _ = child.wait();
            return Err(LumaError::Pty(
                "pty wait thread stopped during launch".into(),
            ));
        }

        if reader_tx.send(reader).is_err() {
            let _ = self.kill(&id);
            return Err(LumaError::Pty(
                "pty reader thread stopped during launch".into(),
            ));
        }
        tracing::info!("spawned pty session {id} ({})", shell.path);
        Ok(id)
    }

    pub fn write(&self, session_id: &str, data: &str) -> Result<()> {
        if data.len() > MAX_INPUT_BYTES {
            return Err(LumaError::InvalidInput("input too large".into()));
        }
        let session = self.get(session_id)?;
        let mut writer = session.writer.lock().unwrap();
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| LumaError::Pty(format!("write failed: {e}")))
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<()> {
        let session = self.get(session_id)?;
        let result = session.master.lock().unwrap().resize(PtySize {
            rows: rows.clamp(2, 500),
            cols: cols.clamp(2, 1000),
            pixel_width: 0,
            pixel_height: 0,
        });
        result.map_err(|e| LumaError::Pty(format!("resize failed: {e}")))
    }

    pub fn kill(&self, session_id: &str) -> Result<()> {
        let session = self
            .sessions
            .lock()
            .unwrap()
            .remove(session_id)
            .ok_or_else(|| LumaError::InvalidInput("unknown terminal session".into()))?;
        // Best-effort terminate; dropping the session below closes the PTY,
        // which ends the attached process group on every platform.
        let _ = session.killer.lock().unwrap().kill();
        drop(session);
        Ok(())
    }

    /// Kill every running session; used during application shutdown so no
    /// child processes outlive the app.
    pub fn kill_all(&self) {
        let sessions: Vec<(String, Arc<PtySession>)> =
            self.sessions.lock().unwrap().drain().collect();
        for (id, session) in sessions {
            let _ = session.killer.lock().unwrap().kill();
            drop(session);
            tracing::info!("killed pty session {id} on shutdown");
        }
    }

    fn get(&self, session_id: &str) -> Result<Arc<PtySession>> {
        self.sessions
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| LumaError::InvalidInput("unknown terminal session".into()))
    }
}

pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let var = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let var = std::env::var_os("HOME");
    var.map(PathBuf::from).filter(|p| p.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn echo_shell() -> ResolvedShell {
        #[cfg(windows)]
        return ResolvedShell {
            path: "cmd.exe".into(),
            args: vec!["/C".into(), "echo luma-pty-test".into()],
            working_directory: None,
            environment: HashMap::new(),
        };
        #[cfg(not(windows))]
        return ResolvedShell {
            path: "/bin/sh".into(),
            args: vec!["-c".into(), "echo luma-pty-test".into()],
            working_directory: None,
            environment: HashMap::new(),
        };
    }

    #[test]
    fn spawns_reads_output_and_reports_exit() {
        let manager = PtyManager::default();
        let output = Arc::new(Mutex::new(Vec::new()));
        let output_clone = Arc::clone(&output);
        let (exit_tx, exit_rx) = mpsc::channel();

        let id = manager
            .spawn(
                echo_shell(),
                80,
                24,
                move |bytes| output_clone.lock().unwrap().extend_from_slice(bytes),
                move |code| {
                    let _ = exit_tx.send(code);
                },
            )
            .unwrap();

        // ConPTY starts with INHERIT_CURSOR and stalls the child until the
        // terminal answers the cursor-position query (ESC[6n). xterm.js does
        // this automatically in the app; do it manually here.
        #[cfg(windows)]
        manager.write(&id, "\x1b[1;1R").unwrap();

        let code = exit_rx
            .recv_timeout(Duration::from_secs(15))
            .expect("shell did not exit in time");
        assert_eq!(code, Some(0));
        assert!(manager.get(&id).is_err());

        let text = String::from_utf8_lossy(&output.lock().unwrap()).to_string();
        assert!(
            text.contains("luma-pty-test"),
            "pty output missing echo: {text:?}"
        );

        assert_cleaned_up(&manager);
    }

    fn assert_cleaned_up(manager: &PtyManager) {
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn interrupted_reads_do_not_truncate_output() {
        struct Interrupted(u8);
        impl Read for Interrupted {
            fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
                self.0 += 1;
                match self.0 {
                    1 | 3 => Err(std::io::ErrorKind::Interrupted.into()),
                    2 | 4 => {
                        bytes[0] = self.0;
                        Ok(1)
                    }
                    5 => Err(std::io::ErrorKind::BrokenPipe.into()),
                    _ => panic!("retried a permanent read failure"),
                }
            }
        }

        let mut seen = Vec::new();
        drain_output(Interrupted(0), |bytes| seen.extend_from_slice(bytes));
        assert_eq!(seen, [2, 4]);
    }

    #[test]
    fn failed_launch_releases_workers_without_sending_callbacks() {
        let manager = PtyManager::default();
        let (tx, rx) = mpsc::channel();
        let mut shell = echo_shell();
        shell.path = std::env::temp_dir()
            .join(uuid::Uuid::new_v4().to_string())
            .to_string_lossy()
            .into_owned();
        let data_tx = tx.clone();
        let result = manager.spawn(
            shell,
            80,
            24,
            move |_| {
                let _ = data_tx.send("data");
            },
            move |_| {
                let _ = tx.send("exit");
            },
        );
        assert!(matches!(result, Err(LumaError::Pty(_))));
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
        assert_cleaned_up(&manager);
    }

    #[cfg(unix)]
    #[test]
    fn exit_waits_for_multiple_buffers_of_output() {
        let manager = PtyManager::default();
        let mut shell = echo_shell();
        let chunk = "output".repeat(160);
        shell.args[1] = format!(
            "n=0; while [ $n -lt 200 ]; do printf '%s' '{chunk}'; n=$((n+1)); done; exit 17"
        );
        let received = Arc::new(Mutex::new(Vec::new()));
        let data = Arc::clone(&received);
        let (tx, rx) = mpsc::channel();
        manager
            .spawn(
                shell,
                80,
                24,
                move |bytes| data.lock().unwrap().extend_from_slice(bytes),
                move |code| {
                    let _ = tx.send((code, received.lock().unwrap().clone()));
                },
            )
            .unwrap();
        let (code, bytes) = rx.recv_timeout(Duration::from_secs(15)).unwrap();
        assert_eq!(code, Some(17));
        assert_eq!(bytes.len(), chunk.len() * 200);
        assert!(bytes
            .chunks(chunk.len())
            .all(|data| data == chunk.as_bytes()));
        assert_cleaned_up(&manager);
    }

    #[test]
    fn kill_terminates_long_running_session() {
        let manager = PtyManager::default();
        let (exit_tx, exit_rx) = mpsc::channel();

        #[cfg(windows)]
        let shell = ResolvedShell {
            path: "cmd.exe".into(),
            args: vec![],
            working_directory: None,
            environment: HashMap::new(),
        };
        #[cfg(not(windows))]
        let shell = ResolvedShell {
            path: "/bin/sh".into(),
            args: vec![],
            working_directory: None,
            environment: HashMap::new(),
        };

        let id = manager
            .spawn(
                shell,
                80,
                24,
                |_| {},
                move |code| {
                    let _ = exit_tx.send(code);
                },
            )
            .unwrap();

        manager.kill(&id).unwrap();
        exit_rx
            .recv_timeout(Duration::from_secs(15))
            .expect("killed shell did not exit");
        assert_cleaned_up(&manager);
    }

    #[test]
    fn write_to_unknown_session_fails() {
        let manager = PtyManager::default();
        assert!(manager.write("nope", "ls\n").is_err());
    }
}
