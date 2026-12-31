import { create } from "zustand";
import { parseLumaError } from "../lib/hosts";
import { queryClient } from "../lib/queryClient";
import {
  inferSeparator,
  joinPath,
  remoteJoin,
  sftpCancel,
  sftpConnect,
  sftpDisconnect,
  sftpDownload,
  sftpUpload,
  type TransferProgress,
} from "../lib/sftp";
import type { PlannedFile } from "../features/sftp/transferPlan";
import {
  cancellationDue,
  cancelWaiting,
  dispatchTransfers,
  enqueueTransfers,
  isActive,
  retryBlocked,
  updateTransfer,
  type TransferEvent,
  type TransferMeta,
  type TransferRecord,
} from "../features/sftp/transferState";

/*
 * SFTP runtime state. Directory listings live in TanStack Query (keys
 * ["sftp-list", sessionId, path] and ["local-list", path]); this store only
 * holds session metadata, the current paths, and the transfer queue.
 *
 * One session is visible at a time. Opening an already connected host selects
 * its existing session. Background transfers continue across host switches.
 */

export type SftpSessionStatus = "connecting" | "connected" | "error";

export type SftpSession = {
  sftpSessionId: string;
  hostId: string;
  status: SftpSessionStatus;
  /** Current remote directory (canonical). */
  remotePath: string;
  errorCategory: string | null;
  errorMessage: string | null;
};

type SftpState = {
  sessions: Record<string, SftpSession>;
  /** The session currently shown in the dual-pane browser. */
  activeSessionId: string | null;
  /** In-flight connect for the host picker (hostId being connected). */
  connectingHostId: string | null;
  connectError: { category: string; message: string } | null;

  /** Current local directory (canonical); null until the first listing. */
  localPath: string | null;

  /** Ordered transfer queue; finished rows persist until cleared. */
  transfers: TransferRecord[];

  connect: (hostId: string) => Promise<void>;
  disconnect: (sessionId: string) => Promise<void>;
  reconnect: (sessionId: string) => Promise<void>;
  clearConnectError: () => void;

  setRemotePath: (sessionId: string, path: string) => void;
  setLocalPath: (path: string) => void;
  setSessionError: (
    sessionId: string,
    error: { category: string; message: string } | null,
  ) => void;

  /** Upload the given local files into a remote directory. */
  upload: (sessionId: string, files: PlannedFile[], remoteDir: string) => void;
  /** Download the given remote files into a local directory. */
  download: (
    sessionId: string,
    files: PlannedFile[],
    localDir: string,
    localSeparator: "/" | "\\",
  ) => void;

  cancelTransfer: (rowId: number) => void;
  cancelQueued: (sessionId: string) => void;
  retryTransfer: (rowId: number) => void;
  clearFinished: () => void;
};

// Many small files can finish in a single frame. Batch by destination and
// wait for any older listing (including a replacement check) to settle.
const pendingRefreshes = new Set<string>();

function invalidateTarget(record: TransferRecord) {
  const key =
    record.kind === "up"
      ? ["sftp-list", record.sessionId, record.targetDir]
      : ["local-list", record.targetDir];
  const target = JSON.stringify(key);
  if (pendingRefreshes.has(target)) return;
  pendingRefreshes.add(target);
  setTimeout(async () => {
    const query = { queryKey: key, exact: true };
    const current = queryClient.getQueryCache().find(query);
    await current?.promise?.catch(() => undefined);
    pendingRefreshes.delete(target);
    void queryClient.invalidateQueries(query, { cancelRefetch: false });
  }, 150);
}

export const useSftpStore = create<SftpState>((set, get) => {
  let nextRowId = 0;

  function updateRow(rowId: number, event: TransferEvent) {
    const rows = get().transfers;
    const index = rows.findIndex((row) => row.rowId === rowId);
    if (index === -1) return; // Finished and cleared or already retried.
    const before = rows[index];
    const after = updateTransfer(before, event, Date.now());
    if (before === after) return;
    const transfers = rows.slice();
    transfers[index] = after;
    set({ transfers });

    if (before.state === "running" && !isActive(after)) {
      invalidateTarget(after);
      // Do not recursively invoke the next file if a start fails synchronously.
      scheduleDispatch();
    }
    const cancelId = cancellationDue(before, after);
    if (cancelId) {
      void sftpCancel(cancelId).catch((error) => {
        updateRow(rowId, {
          type: "cancelFailed",
          message: "Could not cancel transfer. " + parseLumaError(error).message,
        });
      });
    }
  }

  let scheduled = false;
  function scheduleDispatch() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const { transfers, ready } = dispatchTransfers(get().transfers, Date.now());
      if (!ready.length) return;
      // Claim the slots before an early progress event can arrive.
      set({ transfers });
      for (const row of ready) void startTransfer(row);
    });
  }

  function enqueue(batch: TransferMeta[]) {
    if (!batch.length) return;
    set({ transfers: enqueueTransfers(get().transfers, batch, () => ++nextRowId, Date.now()) });
    scheduleDispatch();
  }

  async function startTransfer(row: TransferRecord) {
    const { rowId, sessionId, localPath, remotePath, replace } = row;
    const onProgress = (progress: TransferProgress) =>
      updateRow(rowId, { type: "progress", progress });
    try {
      const handle = row.kind === "up"
        ? await sftpUpload(sessionId, localPath, remotePath, replace, onProgress)
        : await sftpDownload(sessionId, remotePath, localPath, replace, onProgress);
      updateRow(rowId, { type: "started", transferId: handle.transferId });
    } catch (error) {
      updateRow(rowId, { type: "rejected", message: parseLumaError(error).message });
    }
  }

  let connectionAttempt = 0;

  async function closeSession(sessionId: string) {
    if (!get().sessions[sessionId]) return;
    // Stop accepting new work immediately. Transfers already committing a
    // rename can still finish, so keep listening for their terminal events.
    set((state) => {
      const sessions = { ...state.sessions };
      delete sessions[sessionId];
      return {
        sessions,
        transfers: cancelWaiting(state.transfers, sessionId),
        activeSessionId: state.activeSessionId === sessionId
          ? (Object.keys(sessions)[0] ?? null)
          : state.activeSessionId,
      };
    });
    try {
      await sftpDisconnect(sessionId);
    } finally {
      queryClient.removeQueries({ queryKey: ["sftp-list", sessionId] });
    }
  }

  async function openHost(hostId: string, replaceSession?: string) {
    if (!replaceSession && get().connectingHostId === hostId) return;
    const attempt = ++connectionAttempt;
    const existing = Object.values(get().sessions).find((s) => s.hostId === hostId);
    if (existing && !replaceSession) {
      set({ activeSessionId: existing.sftpSessionId, connectingHostId: null, connectError: null });
      return;
    }

    set({ connectingHostId: hostId, connectError: null });
    try {
      if (replaceSession) await closeSession(replaceSession);
      if (attempt !== connectionAttempt) return;

      const { sftpSessionId, initialPath } = await sftpConnect(hostId);
      if (attempt !== connectionAttempt) {
        // Another choice won while SSH was connecting. This session was
        // never shown, so it cannot have any transfers to preserve.
        await sftpDisconnect(sftpSessionId);
        return;
      }
      set((state) => ({
        connectingHostId: null,
        activeSessionId: sftpSessionId,
        sessions: {
          ...state.sessions,
          [sftpSessionId]: {
            sftpSessionId,
            hostId,
            status: "connected",
            remotePath: initialPath,
            errorCategory: null,
            errorMessage: null,
          },
        },
      }));
    } catch (error) {
      if (attempt === connectionAttempt) {
        set({ connectingHostId: null, connectError: parseLumaError(error) });
      }
    }
  }

  return {
    sessions: {},
    activeSessionId: null,
    connectingHostId: null,
    connectError: null,
    localPath: null,
    transfers: [],

    connect: (hostId) => openHost(hostId),

    disconnect: async (sessionId) => {
      const attempt = connectionAttempt;
      try {
        await closeSession(sessionId);
      } catch (error) {
        if (attempt === connectionAttempt) set({ connectError: parseLumaError(error) });
      }
    },

    reconnect: async (sessionId) => {
      const session = get().sessions[sessionId];
      if (session) await openHost(session.hostId, sessionId);
    },

    clearConnectError: () => set({ connectError: null }),

    setRemotePath: (sessionId, path) =>
      set((state) => {
        const session = state.sessions[sessionId];
        if (!session) return {};
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: { ...session, remotePath: path },
          },
        };
      }),

    setLocalPath: (path) => set({ localPath: path }),

    setSessionError: (sessionId, error) =>
      set((state) => {
        const session = state.sessions[sessionId];
        if (!session) return state;
        const category = error?.category ?? null;
        const message = error?.message ?? null;
        if (session.errorCategory === category && session.errorMessage === message) return state;
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...session,
              status: error ? "error" : "connected",
              errorCategory: category,
              errorMessage: message,
            },
          },
        };
      }),

    upload: (sessionId, files, remoteDir) => {
      const session = get().sessions[sessionId];
      if (!session) return;
      enqueue(files.filter((file) => file.kind !== "dir").map((file) => ({
        kind: "up",
        name: file.name,
        localPath: file.path,
        remotePath: remoteJoin(remoteDir, file.name),
        sessionId,
        hostId: session.hostId,
        targetDir: remoteDir,
        replace: file.replace,
      })));
    },

    download: (sessionId, files, localDir, localSeparator) => {
      const session = get().sessions[sessionId];
      if (!session) return;
      enqueue(files.filter((file) => file.kind !== "dir").map((file) => ({
        kind: "down",
        name: file.name,
        localPath: joinPath(localDir, file.name, localSeparator),
        remotePath: file.path,
        sessionId,
        hostId: session.hostId,
        targetDir: localDir,
        replace: file.replace,
      })));
    },

    cancelTransfer: (rowId) => updateRow(rowId, { type: "cancel" }),

    cancelQueued: (sessionId) => set((state) => ({
      transfers: cancelWaiting(state.transfers, sessionId),
    })),

    retryTransfer: (rowId) => {
      const record = get().transfers.find((row) => row.rowId === rowId);
      const session = selectActiveSession(get());
      if (!record || !session || retryBlocked(record, session)) return;
      set((state) => ({
        transfers: state.transfers.filter((row) => row.rowId !== rowId),
      }));
      enqueue([{
        kind: record.kind,
        name: record.name,
        localPath: record.localPath,
        remotePath: record.remotePath,
        hostId: session.hostId,
        sessionId: session.sftpSessionId,
        targetDir: record.targetDir,
        replace: record.replace,
      }]);
    },

    clearFinished: () =>
      set((state) => ({
        transfers: state.transfers.filter(isActive),
      })),
  };
});

/** Count both waiting and dispatched copies for the title-bar badge. */
export function selectActiveTransferCount(state: SftpState): number {
  return state.transfers.reduce((count, row) => count + Number(isActive(row)), 0);
}

/** Include waiting copies in disconnect and reconnect warnings. */
export function selectActiveForSession(
  transfers: TransferRecord[],
  sessionId: string,
): number {
  return transfers.reduce(
    (count, row) => count + Number(row.sessionId === sessionId && isActive(row)), 0,
  );
}

/** Convenience selector for the active session record. */
export function selectActiveSession(state: SftpState): SftpSession | null {
  return state.activeSessionId
    ? (state.sessions[state.activeSessionId] ?? null)
    : null;
}

/** Derive the local separator from the current local path (defaults to "/"). */
export function localSeparator(localPath: string | null): "/" | "\\" {
  return localPath ? inferSeparator(localPath) : "/";
}
