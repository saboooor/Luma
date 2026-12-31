import { memo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Download,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { selectActiveSession, useSftpStore } from "../../stores/sftpStore";
import { isActive, retryBlocked, type TransferRecord } from "./transferState";
import { useHosts } from "../../hooks/useHosts";
import { formatBytes, formatRate } from "../../lib/sftp";
import { cn } from "../../lib/utils";

/*
 * The transfer queue drawer at the bottom of the SFTP screen. Rows are fed by
 * Channel progress events routed through the sftp store — there is no polling.
 * Finished rows persist (with retry) until cleared and survive navigating away,
 * since the queue lives in the store.
 */

const STATE_CHIP: Record<TransferRecord["state"], { label: string; className: string }> = {
  queued: { label: "Queued", className: "bg-raised text-muted" },
  running: { label: "Running", className: "bg-accent/15 text-accent" },
  completed: { label: "Done", className: "bg-green-500/15 text-green-400" },
  failed: { label: "Failed", className: "bg-danger/15 text-danger" },
  cancelled: { label: "Cancelled", className: "bg-muted/15 text-muted" },
};

const PAGE_SIZE = 50;

function needsAttention(row: TransferRecord) {
  return row.state === "failed" || (row.state === "completed" && !!row.errorMessage);
}

export function TransferQueue() {
  const transfers = useSftpStore((s) => s.transfers);
  const session = useSftpStore(selectActiveSession);
  const { data: hosts } = useHosts();
  const cancelQueued = useSftpStore((s) => s.cancelQueued);
  const cancelTransfer = useSftpStore((s) => s.cancelTransfer);
  const retryTransfer = useSftpStore((s) => s.retryTransfer);
  const clearFinished = useSftpStore((s) => s.clearFinished);
  const [collapsed, setCollapsed] = useState(true);

  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState("all");

  let running = 0, queued = 0, waitingHere = 0, issues = 0;
  for (const row of transfers) {
    if (row.state === "running") running++;
    if (row.state === "queued") {
      queued++;
      if (row.sessionId === session?.sftpSessionId) waitingHere++;
    }
    if (needsAttention(row)) issues++;
  }
  const finished = transfers.length - running - queued;
  const matching = filter === "active" ? transfers.filter(isActive)
    : filter === "issues" ? transfers.filter(needsAttention) : transfers;
  const lastPage = Math.max(0, Math.ceil(matching.length / PAGE_SIZE) - 1);
  const current = Math.min(page, lastPage);
  const start = current * PAGE_SIZE;
  const hostName = (id: string) => hosts?.find((host) => host.id === id)?.name ?? "Unknown host";

  if (transfers.length === 0) return null;

  return (
    <div className="shrink-0 border-t border-border bg-surface">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
          className="flex items-center gap-2 text-xs font-semibold text-foreground"
        >
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          Transfers
          {running > 0 && (
            <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
              {running} running
            </span>
          )}
          {queued > 0 && <span className="text-[11px] text-muted">{queued} queued</span>}
          {issues > 0 && (
            <span role="status" className="text-[11px] text-amber-400">
              {issues} need{issues === 1 ? "s" : ""} attention
            </span>
          )}
        </button>
        <div className="flex-1" />
        {!collapsed && session && waitingHere > 0 && (
          <button
            type="button"
            onClick={() => cancelQueued(session.sftpSessionId)}
            className="max-w-60 truncate rounded-md border border-border px-2 py-1 text-[11px] text-muted hover:text-foreground"
            title={`Cancel ${waitingHere} waiting copies for ${hostName(session.hostId)}`}
          >
            Cancel queued for {hostName(session.hostId)} ({waitingHere})
          </button>
        )}
        {finished > 0 && (
          <button
            type="button"
            onClick={() => {
              setPage(0);
              setFilter("all");
              clearFinished();
            }}
            className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted hover:text-foreground"
          >
            <Trash2 size={12} /> Clear finished
          </button>
        )}
      </div>

      {!collapsed && (
        <>
          {(transfers.length > PAGE_SIZE || filter !== "all") && (
            <div className="flex items-center gap-3 px-3 pb-2 text-xs">
              <select
                aria-label="Filter transfers"
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setPage(0);
                }}
                className="rounded border border-border bg-surface p-1"
              >
                <option value="all">All transfers</option>
                <option value="active">Running and queued</option>
                <option value="issues">Needs attention</option>
              </select>
              <span className="flex-1 text-muted">
                {matching.length ? `${start + 1}–${Math.min(start + PAGE_SIZE, matching.length)} of ${matching.length}`
                  : "No matching transfers"}
              </span>
              <button type="button" disabled={!current} onClick={() => setPage(current - 1)}
                className="rounded px-2 py-1 hover:bg-raised disabled:opacity-50">
                Previous transfers
              </button>
              <button type="button" disabled={current === lastPage} onClick={() => setPage(current + 1)}
                className="rounded px-2 py-1 hover:bg-raised disabled:opacity-50">
                Next transfers
              </button>
            </div>
          )}
          <ul key={filter + current} aria-label="Transfer queue" className="max-h-[min(13rem,26vh)] overflow-y-auto px-2 pb-2">
            {matching.slice(start, start + PAGE_SIZE).map((record) => (
              <TransferRow
                key={record.rowId}
                record={record}
                host={hostName(record.hostId)}
                retryReason={retryBlocked(record, session)}
                onCancel={cancelTransfer}
                onRetry={retryTransfer}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const TransferRow = memo(function TransferRow({
  record,
  host,
  retryReason,
  onCancel,
  onRetry,
}: {
  record: TransferRecord;
  host: string;
  retryReason: string | null;
  onCancel: (rowId: number) => void;
  onRetry: (rowId: number) => void;
}) {
  const chip = STATE_CHIP[record.state];
  const retryable = record.state === "failed" || record.state === "cancelled";
  const detail = host + " · " + record.targetDir;
  const indeterminate = record.total === null;
  const percent =
    record.total && record.total > 0
      ? Math.min(100, Math.round((record.transferred / record.total) * 100))
      : 0;

  return (
    <li className="flex items-center gap-3 rounded-md px-2 py-1.5 text-xs hover:bg-raised">
      <span className="shrink-0 text-muted">
        {record.kind === "up" ? <Upload size={14} /> : <Download size={14} />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium text-foreground" title={record.name}>
            {record.name}
          </span>
          <span
            className={cn(
              "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
              chip.className,
            )}
          >
            {record.cancelRequested ? "Cancelling…" : chip.label}
          </span>
        </div>

        <p className="truncate text-[10px] text-muted" title={detail}>{detail}</p>

        {record.state === "running" && (
          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-border">
            <div
              className={cn(
                "h-full rounded-full bg-accent",
                indeterminate && "w-1/3 animate-pulse",
              )}
              style={indeterminate ? undefined : { width: `${percent}%` }}
            />
          </div>
        )}

        <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted">
          <span>
            {formatBytes(record.transferred)}
            {record.total != null && ` / ${formatBytes(record.total)}`}
          </span>
          {record.state === "running" && record.rate > 0 && (
            <span>{formatRate(record.rate)}</span>
          )}
        </div>
        {retryable && retryReason && (
          <p className="mt-1 text-[11px] text-muted">{retryReason}</p>
        )}
        {record.errorMessage && (
          <p role="status" className={cn(
            "mt-1 select-text break-words text-[11px]",
            record.state === "completed" ? "text-amber-400" : "text-danger",
          )}>
            {record.errorMessage}
          </p>
        )}
      </div>

      {isActive(record) ? (
        <button
          type="button"
          disabled={record.cancelRequested}
          onClick={() => onCancel(record.rowId)}
          aria-label={`Cancel transfer of ${record.name}`}
          title="Cancel"
          className="shrink-0 rounded p-1 text-muted hover:text-danger"
        >
          <X size={14} />
        </button>
      ) : retryable ? (
        <button
          type="button"
          disabled={retryReason !== null}
          onClick={() => onRetry(record.rowId)}
          aria-label={`Retry transfer of ${record.name}`}
          title={retryReason ?? "Retry"}
          className="shrink-0 rounded p-1 text-muted hover:text-accent disabled:opacity-50"
        >
          <RotateCcw size={14} />
        </button>
      ) : (
        <span className="w-6 shrink-0" />
      )}
    </li>
  );
});
