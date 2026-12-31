import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Download, Plug, RefreshCw, Upload } from "lucide-react";
import { useHosts } from "../../hooks/useHosts";
import {
  localListKey,
  sftpListKey,
  useLocalList,
  useSftpList,
} from "../../hooks/useSftp";
import {
  selectActiveSession,
  selectRunningForSession,
  useSftpStore,
} from "../../stores/sftpStore";
import {
  inferSeparator,
  localList,
  sftpList,
  type SftpEntry,
} from "../../lib/sftp";
import { parseLumaError } from "../../lib/hosts";
import { describeSshError } from "../hosts/sshErrors";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { HostPicker } from "./HostPicker";
import { FilePane } from "./FilePane";
import { TransferQueue } from "./TransferQueue";
import { endDrag, type PaneScope } from "./dragState";
import { planTransfers } from "./transferPlan";

type PendingOverwrite = {
  collisions: string[];
  destination: string;
  total: number;
  run: () => void;
};

export function SftpScreen() {
  const activeSession = useSftpStore(selectActiveSession);
  const activeSessionId = useSftpStore((s) => s.activeSessionId);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {activeSession && <SessionBar activeId={activeSession.sftpSessionId} />}
      <div className="min-h-0 flex-1">
        {activeSession && activeSessionId
          ? <ConnectedView key={activeSessionId} sessionId={activeSessionId} />
          : <HostPicker />}
      </div>
      <TransferQueue />
    </div>
  );
}

function SessionBar({ activeId }: { activeId: string }) {
  const sessions = useSftpStore((s) => s.sessions);
  const connect = useSftpStore((s) => s.connect);
  const connecting = useSftpStore((s) => s.connectingHostId);
  const error = useSftpStore((s) => s.connectError);
  const dismiss = useSftpStore((s) => s.clearConnectError);
  const { data: hosts } = useHosts();
  const open = Object.values(sessions);
  if (open.length < 2 && !connecting && !error) return null;

  return (
    <div className="flex flex-wrap items-center gap-3 px-3 pt-2 text-xs">
      {open.length > 1 && (
        <label className="flex min-w-0 items-center gap-2 text-muted">
          Open sessions
          <select
            aria-label="Open SFTP sessions"
            className="max-w-64 rounded-md border border-border bg-surface px-2 py-1 text-foreground"
            value={activeId}
            onChange={(event) => {
              const next = sessions[event.target.value];
              if (next) void connect(next.hostId);
            }}
          >
            {open.map((item) => {
              const host = hosts?.find((h) => h.id === item.hostId);
              return (
                <option key={item.sftpSessionId} value={item.sftpSessionId}>
                  {host ? host.name + " · " + host.hostname : "Unknown host · " + item.hostId}
                </option>
              );
            })}
          </select>
        </label>
      )}
      {connecting && <span role="status" className="text-muted">Connecting…</span>}
      {error && (
        <div role="alert" className="flex min-w-0 flex-1 items-center gap-2 text-danger">
          <span className="min-w-0 flex-1 break-words">
            {describeSshError(error.category, error.message)}
          </span>
          <button type="button" onClick={dismiss}>Dismiss</button>
        </div>
      )}
    </div>
  );
}

function ConnectedView({ sessionId }: { sessionId: string }) {
  const queryClient = useQueryClient();
  const { data: hosts } = useHosts();

  const session = useSftpStore((s) => s.sessions[sessionId]);
  const localPath = useSftpStore((s) => s.localPath);
  const setLocalPath = useSftpStore((s) => s.setLocalPath);
  const setRemotePath = useSftpStore((s) => s.setRemotePath);
  const setSessionError = useSftpStore((s) => s.setSessionError);
  const disconnect = useSftpStore((s) => s.disconnect);
  const reconnect = useSftpStore((s) => s.reconnect);
  const upload = useSftpStore((s) => s.upload);
  const download = useSftpStore((s) => s.download);
  const runningForSession = useSftpStore((s) =>
    selectRunningForSession(s.transfers, sessionId),
  );

  const [pendingOverwrite, setPendingOverwrite] =
    useState<PendingOverwrite | null>(null);
  const [pendingAction, setPendingAction] = useState<"Disconnect" | "Reconnect" | null>(null);
  const [checking, setChecking] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const lookup = useRef(0);
  useEffect(() => () => {
    lookup.current++;
    endDrag();
  }, []);

  const remotePath = session?.remotePath ?? "";
  const remoteListing = useSftpList(sessionId, remotePath);
  const localListing = useLocalList(localPath);

  // Canonicalize local path from the resolved listing (first load / typed path).
  useEffect(() => {
    const canonical = localListing.data?.path;
    if (canonical && canonical !== localPath) setLocalPath(canonical);
  }, [localListing.data?.path, localPath, setLocalPath]);

  // Canonicalize remote path from the resolved listing.
  useEffect(() => {
    const canonical = remoteListing.data?.path;
    if (canonical && canonical !== remotePath) setRemotePath(sessionId, canonical);
  }, [remoteListing.data?.path, remotePath, sessionId, setRemotePath]);

  // A folder can fail while the connection is still usable. A later
  // successful listing should re-enable retries on this same session.
  useEffect(() => {
    if (remoteListing.isError) {
      setSessionError(sessionId, parseLumaError(remoteListing.error));
    } else if (remoteListing.isSuccess) {
      setSessionError(sessionId, null);
    }
  }, [remoteListing.isError, remoteListing.isSuccess, remoteListing.error, sessionId, setSessionError]);

  const localSep = inferSeparator(localPath ?? localListing.data?.path ?? "/");
  const effectiveLocalPath = localPath ?? localListing.data?.path ?? "";

  const host = useMemo(
    () => (hosts ?? []).find((h) => h.id === session?.hostId),
    [hosts, session?.hostId],
  );
  const hostLabel = host?.name ?? "Remote";
  const hostSubtitle = host ? `${host.username ? `${host.username}@` : ""}${host.hostname}` : undefined;

  // A drop can target a directory neither pane has visited. Refresh the
  // actual destination before asking about replacements, then send the
  // approved sizes and modification times for the backend to recheck.
  const requestTransfer = async (
    sourceScope: PaneScope,
    entries: SftpEntry[],
    targetDir: string,
  ) => {
    if (checking || pendingOverwrite || !entries.some((e) => e.kind !== "dir")) return;
    const toRemote = sourceScope === "local";
    const path = targetDir === "__counterpart__"
      ? toRemote ? remotePath : effectiveLocalPath
      : targetDir;
    if (!path) return;

    const request = ++lookup.current;
    setChecking(true);
    setTransferError(null);
    try {
      const listing = await queryClient.fetchQuery({
        queryKey: toRemote ? sftpListKey(sessionId, path) : localListKey(path),
        queryFn: () => toRemote ? sftpList(sessionId, path) : localList(path),
        staleTime: 0,
        retry: false,
      });
      if (lookup.current !== request) return;
      const destination = listing.path;
      const separator = toRemote ? "/" : inferSeparator(destination);
      const { files, collisions } = planTransfers(entries, listing, separator);
      const run = () => {
        if (toRemote) upload(sessionId, files, destination);
        else download(sessionId, files, destination, separator);
      };
      if (collisions.length) {
        setPendingOverwrite({ collisions, destination, total: files.length, run });
      } else {
        run();
      }
    } catch (error) {
      if (lookup.current === request) setTransferError(parseLumaError(error).message);
    } finally {
      if (lookup.current === request) setChecking(false);
    }
  };

  const changeConnection = (action: "Disconnect" | "Reconnect") => {
    lookup.current++;
    setChecking(false);
    setPendingOverwrite(null);
    setPendingAction(null);
    if (action === "Reconnect") void reconnect(sessionId);
    else void disconnect(sessionId);
  };

  const requestChange = (action: "Disconnect" | "Reconnect") => {
    if (runningForSession > 0) setPendingAction(action);
    else changeConnection(action);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {remoteListing.isError && session?.status === "error" && (
        <div className="flex items-center gap-3 border-b border-danger/40 bg-danger/10 px-4 py-2 text-xs text-danger">
          <span className="flex-1">
            The SFTP session reported an error:{" "}
            {describeSshError(session.errorCategory, session.errorMessage)}
          </span>
          <button
            type="button"
            onClick={() => requestChange("Reconnect")}
            className="flex items-center gap-1.5 rounded-md border border-danger/50 px-2.5 py-1 font-medium text-danger hover:bg-danger/15"
          >
            <RefreshCw size={12} /> Reconnect
          </button>
        </div>
      )}

      {checking && (
        <div role="status" className="px-4 pt-2 text-xs text-muted">
          Checking destination…
        </div>
      )}
      {transferError && (
        <div role="alert" className="flex items-center gap-2 px-4 pt-2 text-xs text-danger">
          <span className="min-w-0 flex-1 break-words">{transferError}</span>
          <button type="button" onClick={() => setTransferError(null)}>Dismiss</button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 gap-3 p-3">
        <FilePane
          scope="local"
          title="Local"
          sessionId={null}
          path={effectiveLocalPath}
          separator={localSep}
          listing={localListing}
          onNavigate={(p) => setLocalPath(p)}
          transferLabel="Upload"
          transferIcon={<Upload size={13} />}
          canTransfer={!checking && !pendingOverwrite}
          onRequestTransfer={requestTransfer}
        />
        <FilePane
          scope="remote"
          title={hostLabel}
          subtitle={hostSubtitle}
          sessionId={sessionId}
          path={remotePath}
          separator="/"
          listing={remoteListing}
          onNavigate={(p) => setRemotePath(sessionId, p)}
          transferLabel="Download"
          transferIcon={<Download size={13} />}
          canTransfer={!checking && !pendingOverwrite}
          onRequestTransfer={requestTransfer}
          headerExtra={
            <button
              type="button"
              onClick={() => requestChange("Disconnect")}
              className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-[11px] text-muted hover:border-danger hover:text-danger"
            >
              <Plug size={12} /> Disconnect
            </button>
          }
        />
      </div>

      <ConfirmDialog
        open={pendingOverwrite !== null}
        onOpenChange={(o) => !o && setPendingOverwrite(null)}
        title="Replace existing files?"
        confirmLabel="Replace"
        destructive
        onConfirm={() => {
          pendingOverwrite?.run();
          setPendingOverwrite(null);
        }}
        message={
          <div className="space-y-2">
            <p>
              {pendingOverwrite?.collisions.length} of {pendingOverwrite?.total}{" "}
              file{pendingOverwrite?.total === 1 ? "" : "s"} already exist at the
              destination and will be replaced in{" "}
              <span className="break-all font-mono">{pendingOverwrite?.destination}</span>.
            </p>
            <ul className="max-h-32 overflow-y-auto rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground/90">
              {pendingOverwrite?.collisions.map((name) => (
                <li key={name} className="break-all">
                  {name}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted">
              If the size or modification time changes, the transfer stops and keeps that file.
            </p>
          </div>
        }
      />

      <ConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(open) => !open && setPendingAction(null)}
        title={(pendingAction ?? "Disconnect") + " SFTP"}
        destructive
        confirmLabel={pendingAction ?? "Disconnect"}
        onConfirm={() => pendingAction && changeConnection(pendingAction)}
        message={runningForSession > 0 ? (
          <>
            Cancel {runningForSession} running transfer{runningForSession === 1 ? "" : "s"} and
            {pendingAction === "Reconnect" ? " reconnect" : " disconnect"}? A file already being
            put in place may still finish.
          </>
        ) : (
          <>All transfers have finished. {pendingAction} anyway?</>
        )}
      />
    </div>
  );
}
