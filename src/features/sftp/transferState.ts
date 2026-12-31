import type { Replacement, TransferProgress, TransferState } from "../../lib/sftp";

export type TransferMeta = {
  kind: "up" | "down";
  name: string;
  localPath: string;
  remotePath: string;
  hostId: string;
  sessionId: string;
  /** The destination listing to refresh when this transfer finishes. */
  targetDir: string;
  replace: Replacement | null;
};

export type TransferRecord = TransferMeta & {
  /** Available synchronously, even before the backend accepts the request. */
  rowId: number;
  transferId: string | null;
  cancelRequested: boolean;
  transferred: number;
  total: number | null;
  state: "queued" | TransferState;
  errorMessage: string | null;
  lastTickAt: number;
  rate: number;
};

export type TransferEvent =
  | { type: "started"; transferId: string }
  | { type: "progress"; progress: TransferProgress }
  | { type: "rejected"; message: string }
  | { type: "cancel" }
  | { type: "cancelFailed"; message: string };

export function queuedTransfer(rowId: number, meta: TransferMeta, now: number): TransferRecord {
  return {
    ...meta,
    rowId,
    transferId: null,
    cancelRequested: false,
    transferred: 0,
    total: null,
    state: "queued",
    errorMessage: null,
    lastTickAt: now,
    rate: 0,
  };
}

export function isActive(row: TransferRecord): boolean {
  return row.state === "queued" || row.state === "running";
}

function destination(file: TransferMeta): string {
  // Downloads share a local namespace even when their sources differ.
  return file.kind === "up"
    ? JSON.stringify([file.hostId, file.remotePath])
    : JSON.stringify([file.localPath]);
}

/** Reserve destinations while waiting too. A second request must not become
 * a later replacement just because the first one has since completed. */
export function enqueueTransfers(
  rows: TransferRecord[], batch: TransferMeta[], nextId: () => number, now: number,
): TransferRecord[] {
  const reserved = new Set(rows.filter(isActive).map(destination));
  const next = rows.slice();
  for (const file of batch) {
    const key = destination(file);
    const row = queuedTransfer(nextId(), file, now);
    if (reserved.has(key)) {
      row.state = "failed";
      row.errorMessage = "A transfer to this destination is already queued or running.";
    } else {
      reserved.add(key);
    }
    next.push(row);
  }
  return next;
}

// A successful start only returns a handle. Keep the slot until a terminal
// progress event arrives, even if cancellation has already been requested.
const MAX_CONCURRENT = 4;
export function dispatchTransfers(rows: TransferRecord[], now: number) {
  let slots = MAX_CONCURRENT;
  for (const row of rows) {
    if (row.state === "running") slots--;
  }
  const ready: TransferRecord[] = [];
  let transfers = rows;
  for (let i = 0; slots > 0 && i < rows.length; i++) {
    if (rows[i].state !== "queued") continue;
    if (transfers === rows) transfers = rows.slice();
    const row: TransferRecord = { ...rows[i], state: "running", lastTickAt: now };
    transfers[i] = row;
    ready.push(row);
    slots--;
  }
  return { transfers, ready };
}

export function cancelWaiting(rows: TransferRecord[], sessionId: string): TransferRecord[] {
  return rows.map((row) => row.sessionId === sessionId && row.state === "queued"
    ? { ...row, state: "cancelled" }
    : row);
}

/** The progress channel can run before the start promise settles. Either
 * source can supply the backend ID, but neither can reopen a finished row. */
export function updateTransfer(
  row: TransferRecord,
  event: TransferEvent,
  now: number,
): TransferRecord {
  if (row.state === "queued" && event.type === "cancel") return { ...row, state: "cancelled" };
  if (row.state !== "running") return row;
  switch (event.type) {
    case "started":
      return row.transferId ? row : { ...row, transferId: event.transferId };
    case "rejected":
      return { ...row, state: "failed", cancelRequested: false, errorMessage: event.message };
    case "cancel":
      return row.cancelRequested ? row : { ...row, cancelRequested: true, errorMessage: null };
    case "cancelFailed":
      return { ...row, cancelRequested: false, errorMessage: event.message };
    case "progress": {
      const progress = event.progress;
      if (row.transferId && row.transferId !== progress.transferId) return row;
      const running = progress.state === "running";
      if (running && progress.transferred < row.transferred) return row;
      const elapsed = (now - row.lastTickAt) / 1000;
      const delta = progress.transferred - row.transferred;
      return {
        ...row,
        transferId: progress.transferId,
        transferred: Math.max(progress.transferred, row.transferred),
        total: progress.total ?? row.total,
        state: progress.state,
        cancelRequested: running && row.cancelRequested,
        errorMessage: running ? row.errorMessage : progress.errorMessage,
        lastTickAt: now,
        rate: elapsed > 0 && delta > 0 ? delta / elapsed : row.rate,
      };
    }
  }
}

/** Dispatch once, whether the click or the backend ID arrived first. */
export function cancellationDue(before: TransferRecord, after: TransferRecord): string | null {
  return after.cancelRequested && !(before.transferId && before.cancelRequested)
    ? after.transferId
    : null;
}

export function retryBlocked(
  row: TransferRecord,
  session: { hostId: string; sftpSessionId: string; status: string } | null,
): string | null {
  if (row.state !== "failed" && row.state !== "cancelled") return "Cannot retry this transfer.";
  if (!session || session.hostId !== row.hostId || session.status !== "connected") {
    return "Connect to the original host to retry.";
  }
  if (row.replace && row.sessionId !== session.sftpSessionId) {
    return "Select the file again to confirm replacement in this session.";
  }
  return null;
}
