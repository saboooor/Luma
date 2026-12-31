import { Channel, invoke } from "@tauri-apps/api/core";

/*
 * Typed invoke wrappers for the Phase 6 SFTP backend, mirroring the style of
 * src/lib/ssh.ts and src/lib/portForwards.ts. All types are camelCase; optional
 * fields arrive as `null`. The frontend has NO filesystem access of its own —
 * even "local" browsing goes through backend commands. Secrets are never
 * handled here.
 *
 * Transfers stream a Channel<TransferProgress>. After a transfer starts, runtime
 * errors arrive on that channel as the single terminal event (the invoke itself
 * resolves with the transferId). The backend forgets finished transfers, so the
 * store retains them for the visible queue.
 */

export type SftpKind = "file" | "dir" | "symlink" | "other";

export type SftpEntry = {
  name: string;
  /** Canonical absolute path, using the scope's separator style. */
  path: string;
  kind: SftpKind;
  size: number | null;
  /** Unix seconds, or null when the backend could not read it. */
  modifiedAt: number | null;
  /** Permission string (e.g. "rwxr-xr-x") on remote; often null locally. */
  permissions: string | null;
};

/** Version of the existing destination the user confirmed. Null means create only. */
export type Replacement = Pick<SftpEntry, "size" | "modifiedAt">;

export type DirectoryListing = {
  /** Canonical path the backend resolved (may differ from the requested one). */
  path: string;
  entries: SftpEntry[];
};

export type TransferState = "running" | "completed" | "failed" | "cancelled";

export type TransferProgress = {
  transferId: string;
  transferred: number;
  total: number | null;
  state: TransferState;
  errorMessage: string | null;
};

export type SftpSessionInfo = { sftpSessionId: string; hostId: string };
export type SftpConnectResult = { sftpSessionId: string; initialPath: string };
export type TransferHandle = { transferId: string };

// Session lifecycle ----------------------------------------------------------

export function sftpConnect(hostId: string): Promise<SftpConnectResult> {
  return invoke<SftpConnectResult>("sftp_connect", { hostId });
}

export function sftpDisconnect(sftpSessionId: string): Promise<void> {
  return invoke<void>("sftp_disconnect", { sftpSessionId });
}

export function sftpSessions(): Promise<SftpSessionInfo[]> {
  return invoke<SftpSessionInfo[]>("sftp_sessions", {});
}

// Remote operations ----------------------------------------------------------

export function sftpList(sessionId: string, path: string): Promise<DirectoryListing> {
  return invoke<DirectoryListing>("sftp_list", { sessionId, path });
}

export function sftpMkdir(sessionId: string, path: string): Promise<void> {
  return invoke<void>("sftp_mkdir", { sessionId, path });
}

export function sftpRename(sessionId: string, from: string, to: string): Promise<void> {
  return invoke<void>("sftp_rename", { sessionId, from, to });
}

export function sftpDelete(
  sessionId: string,
  path: string,
  recursive: boolean,
): Promise<void> {
  return invoke<void>("sftp_delete", { sessionId, path, recursive });
}

// Local operations (backend-mediated; the frontend has no fs access) ---------

export function localList(path: string | null): Promise<DirectoryListing> {
  return invoke<DirectoryListing>("local_list", { path });
}

export function localMkdir(path: string): Promise<void> {
  return invoke<void>("local_mkdir", { path });
}

export function localRename(from: string, to: string): Promise<void> {
  return invoke<void>("local_rename", { from, to });
}

export function localDelete(path: string, recursive: boolean): Promise<void> {
  return invoke<void>("local_delete", { path, recursive });
}

// Transfers ------------------------------------------------------------------

export function sftpUpload(
  sessionId: string,
  localPath: string,
  remotePath: string,
  replace: Replacement | null,
  onProgress: (progress: TransferProgress) => void,
): Promise<TransferHandle> {
  const channel = new Channel<TransferProgress>();
  channel.onmessage = onProgress;
  return invoke<TransferHandle>("sftp_upload", {
    sessionId,
    localPath,
    remotePath,
    replace,
    onProgress: channel,
  });
}

export function sftpDownload(
  sessionId: string,
  remotePath: string,
  localPath: string,
  replace: Replacement | null,
  onProgress: (progress: TransferProgress) => void,
): Promise<TransferHandle> {
  const channel = new Channel<TransferProgress>();
  channel.onmessage = onProgress;
  return invoke<TransferHandle>("sftp_download", {
    sessionId,
    remotePath,
    localPath,
    replace,
    onProgress: channel,
  });
}

export function sftpCancel(transferId: string): Promise<void> {
  return invoke<void>("sftp_cancel", { transferId });
}

// Formatting + path helpers --------------------------------------------------

const BYTE_UNITS = ["KiB", "MiB", "GiB", "TiB", "PiB"];

/** Human-readable byte size. Defensive against null / negative / non-finite. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${BYTE_UNITS[unit]}`;
}

/** Format a transfer rate in bytes/second. */
export function formatRate(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  return `${formatBytes(bytesPerSecond)}/s`;
}

// One formatter for this year's files and one for older dates. Creating
// a formatter per row is expensive in large directories.
const modifiedFormats = new Map<boolean, Intl.DateTimeFormat>();

/** Format a unix-seconds timestamp defensively (null / bogus -> em dash). */
export function formatModified(unixSeconds: number | null | undefined): string {
  if (unixSeconds == null || !Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return "—";
  }
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  const sameYear = date.getFullYear() === new Date().getFullYear();
  let formatter = modifiedFormats.get(sameYear);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, {
      year: sameYear ? undefined : "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    modifiedFormats.set(sameYear, formatter);
  }
  return formatter.format(date);
}

/** Passthrough for the backend permission string (null -> em dash). */
export function formatPermissions(permissions: string | null | undefined): string {
  return permissions && permissions.length > 0 ? permissions : "—";
}

export { breadcrumbSegments, inferSeparator, joinPath, parentPath, remoteJoin } from "./sftpPaths";
