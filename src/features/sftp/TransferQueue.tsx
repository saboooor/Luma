import { useState } from "react";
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
import { retryBlocked, type TransferRecord } from "./transferState";
import { useHosts } from "../../hooks/useHosts";
import { formatBytes, formatRate, type TransferState } from "../../lib/sftp";
import { cn } from "../../lib/utils";

/*
 * The transfer queue drawer at the bottom of the SFTP screen. Rows are fed by
 * Channel progress events routed through the sftp store — there is no polling.
 * Finished rows persist (with retry) until cleared and survive navigating away,
 * since the queue lives in the store.
 */

const STATE_CHIP: Record<TransferState, { label: string; className: string }> = {
  running: { label: "Running", className: "bg-accent/15 text-accent" },
  completed: { label: "Done", className: "bg-green-500/15 text-green-400" },
  failed: { label: "Failed", className: "bg-danger/15 text-danger" },
  cancelled: { label: "Cancelled", className: "bg-muted/15 text-muted" },
};

export function TransferQueue() {
  const transfers = useSftpStore((s) => s.transfers);
  const session = useSftpStore(selectActiveSession);
  const { data: hosts } = useHosts();
  const cancelTransfer = useSftpStore((s) => s.cancelTransfer);
  const retryTransfer = useSftpStore((s) => s.retryTransfer);
  const clearFinished = useSftpStore((s) => s.clearFinished);
  const [collapsed, setCollapsed] = useState(true);

  const active = transfers.filter((t) => t.state === "running").length;
  const finished = transfers.length - active;
  const issues = transfers.filter(
    (t) => t.state === "failed" || (t.state === "completed" && t.errorMessage),
  ).length;

  if (transfers.length === 0) return null;

  return (
    <div className="shrink-0 border-t border-border bg-surface">
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
          className="flex items-center gap-2 text-xs font-semibold text-foreground"
        >
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          Transfers
          {active > 0 && (
            <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
              {active} active
            </span>
          )}
          {issues > 0 && (
            <span role="status" className="text-[11px] text-amber-400">
              {issues} need{issues === 1 ? "s" : ""} attention
            </span>
          )}
        </button>
        <div className="flex-1" />
        {finished > 0 && (
          <button
            type="button"
            onClick={clearFinished}
            className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted hover:text-foreground"
          >
            <Trash2 size={12} /> Clear finished
          </button>
        )}
      </div>

      {!collapsed && (
        <ul className="max-h-52 overflow-y-auto px-2 pb-2">
          {transfers.map((record) => (
            <TransferRow
              key={record.rowId}
              record={record}
              host={hosts?.find((h) => h.id === record.hostId)?.name ?? "Unknown host"}
              retryReason={retryBlocked(record, session)}
              onCancel={() => cancelTransfer(record.rowId)}
              onRetry={() => retryTransfer(record.rowId)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function TransferRow({
  record,
  host,
  retryReason,
  onCancel,
  onRetry,
}: {
  record: TransferRecord;
  host: string;
  retryReason: string | null;
  onCancel: () => void;
  onRetry: () => void;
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

      {record.state === "running" ? (
        <button
          type="button"
          disabled={record.cancelRequested}
          onClick={onCancel}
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
          onClick={onRetry}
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
}
