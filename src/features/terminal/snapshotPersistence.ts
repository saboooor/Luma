import { SETTING_KEYS } from "../../types";
import { setSetting } from "../../lib/settings";
import { useSessionStore } from "../../stores/sessionStore";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { serializeWorkspace } from "./sessionSnapshot";
import { createSnapshotWriter } from "./snapshotWriter";

const DEBOUNCE_MS = 500;

async function writeSnapshot(): Promise<void> {
  const { tabs, sessions, activeTabId } = useSessionStore.getState();
  const snapshot = serializeWorkspace(tabs, sessions, activeTabId);
  await setSetting(SETTING_KEYS.workspaceSnapshot, snapshot);
}

/**
 * Subscribe to workspace changes and persist the snapshot to the device-local
 * `workspace.snapshot` setting: debounced during normal use and flushed
 * immediately when the window is closing. Writes go straight through
 * `setSetting` (not React Query) so continuous snapshots never invalidate the
 * settings cache — and because the write touches no session state, it cannot
 * feed back into a persistence loop. Returns a cleanup function.
 */
export function startSnapshotPersistence(saveInitial = true): () => void {
  let disposed = false;
  const writer = createSnapshotWriter(writeSnapshot, DEBOUNCE_MS);

  // Live titles and connection progress can change continuously. They aren't
  // persisted and must not keep postponing a pending layout save.
  const unsubscribe = useSessionStore.subscribe((state, prev) => {
    if (
      state.tabs !== prev.tabs ||
      state.activeTabId !== prev.activeTabId ||
      state.sessions.length !== prev.sessions.length ||
      (state.sessions !== prev.sessions &&
        state.sessions.some((session, i) =>
          session.id !== prev.sessions[i].id || session.restore !== prev.sessions[i].restore
        ))
    ) {
      writer.schedule();
    }
  });

  // If loading settings failed, don't overwrite an unread workspace with an
  // empty one. Opening or closing panes still schedules a normal save.
  if (saveInitial || useSessionStore.getState().tabs.length > 0) writer.schedule();

  // Flush the latest snapshot before the window closes. Remove the listener
  // before issuing the final close: on some platforms a recursive close from
  // inside a prevented close-request is ignored while the listener is active.
  let closing = false;
  let unlistenClose: (() => void) | undefined;
  const win = getCurrentWindow();
  const listenForClose = () => {
    void win
      .onCloseRequested(async (event) => {
        // Tauri destroys the window after every unprevented close request,
        // including a second click while the original flush is still pending.
        event.preventDefault();
        if (closing || disposed) return;
        closing = true;
        try {
          // A save already in flight may have failed while we waited. Give
          // the latest layout one more chance without trapping the window.
          if (!(await writer.flush()) && !disposed) await writer.flush();
          if (disposed) return;
          await unlistenClose?.();
          unlistenClose = undefined;
          if (!disposed) await win.close();
        } catch {
          closing = false;
          if (!disposed && !unlistenClose) listenForClose();
        }
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenClose = unlisten;
      })
      .catch(() => {
        // Window events may be unavailable outside Tauri.
      });
  };
  listenForClose();

  // Last-ditch best-effort flush for hard reloads/navigations.
  const onBeforeUnload = () => {
    void writer.flush();
  };
  window.addEventListener("beforeunload", onBeforeUnload);

  return () => {
    disposed = true;
    writer.dispose();
    unsubscribe();
    unlistenClose?.();
    window.removeEventListener("beforeunload", onBeforeUnload);
  };
}
