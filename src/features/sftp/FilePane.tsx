import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  AlertTriangle,
  ChevronRight,
  CornerLeftUp,
  FolderPlus,
  RefreshCw,
  SquarePen,
} from "lucide-react";
import {
  breadcrumbSegments,
  parentPath,
  type DirectoryListing,
  type SftpEntry,
} from "../../lib/sftp";
import { parseLumaError } from "../../lib/hosts";
import { cn } from "../../lib/utils";
import { ContextMenu, type MenuAction } from "../../components/ContextMenu";
import { FileRow, type FileControls } from "./FileRow";
import { fileOffset, useFileWindow } from "./useFileWindow";
import { FileActionDialog, type FileAction } from "./FileActionDialog";
import { emptySelection, moveFocus, selectFile, visibleSelection } from "./fileSelection";
import {
  beginDrag,
  endDrag,
  LUMA_DND_TYPE,
  peekDrag,
  type PaneScope,
} from "./dragState";

const EMPTY_LIST: SftpEntry[] = [];

type FilePaneProps = {
  scope: PaneScope;
  title: string;
  subtitle?: string;
  /** Remote session id; null for the local pane. */
  sessionId: string | null;
  path: string;
  separator: "/" | "\\";
  listing: UseQueryResult<DirectoryListing>;
  onNavigate: (path: string) => void;
  transferLabel: string;
  transferIcon: React.ReactNode;
  canTransfer: boolean;
  onRequestTransfer: (
    sourceScope: PaneScope,
    entries: SftpEntry[],
    targetDir: string,
  ) => void;
  headerExtra?: React.ReactNode;
};

export function FilePane({
  scope,
  title,
  subtitle,
  sessionId,
  path,
  separator,
  listing,
  onNavigate,
  transferLabel,
  transferIcon,
  canTransfer,
  onRequestTransfer,
  headerExtra,
}: FilePaneProps) {
  const [filter, setFilter] = useState("");
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState(path);
  const [selection, setSelection] = useState(emptySelection);
  const [dropActive, setDropActive] = useState(false);

  const [action, setAction] = useState<FileAction | null>(null);
  const pane = useRef<HTMLDivElement>(null);
  const previousAction = useRef<FileAction | null>(null);
  useEffect(() => {
    const previous = previousAction.current;
    previousAction.current = action;
    if (!previous || action) return;

    // Radix has no Dialog.Trigger to return to when a row menu opens a dialog.
    const row = previous.kind !== "mkdir"
      ? pane.current?.querySelector<HTMLElement>('[role="row"][tabindex="0"]')
      : null;
    (row ?? pane.current?.querySelector<HTMLElement>('[aria-label="New folder"]'))?.focus();
  }, [action]);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const directory = listing.isError ? undefined : listing.data?.path;
  const newFolder = () => {
    if (directory) setAction({ kind: "mkdir", directory });
  };

  const parent = parentPath(path, separator);

  const entries = listing.isError ? EMPTY_LIST : listing.data?.entries ?? EMPTY_LIST;
  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle ? entries.filter((e) => e.name.toLowerCase().includes(needle)) : entries;
  }, [entries, filter]);
  const paths = useMemo(() => visible.map((entry) => entry.path), [visible]);
  const shown = useMemo(() => new Set(paths), [paths]);
  const { viewport, grid, measure, indexes, tabStop, setFocusedPath, focusRow } =
    useFileWindow(paths, directory, filter);
  useEffect(() => {
    setSelection((prev) => visibleSelection(prev, shown));
  }, [shown]);

  // Selections span the entire filtered listing, even when only a few rows
  // are mounted. A newly hidden file must not be included in any action.
  const selected = selection.paths;
  const { selectedEntries, transferableSelected } = useMemo(() => {
    const selectedEntries = selected.size ? visible.filter((entry) => selected.has(entry.path)) : [];
    return { selectedEntries, transferableSelected: selectedEntries.filter((e) => e.kind !== "dir") };
  }, [selected, visible]);
  const hasDirSelected = transferableSelected.length !== selectedEntries.length;

  const clearSelection = useCallback(() => {
    setSelection(emptySelection);
    setFocusedPath(null);
  }, [setFocusedPath]);

  const controls = useMemo<FileControls>(() => {
    const selectOnly = (entry: SftpEntry) => {
      setSelection({ paths: new Set([entry.path]), anchor: entry.path });
      setFocusedPath(entry.path);
    };

    const onRowClick = (event: React.MouseEvent, index: number) => {
      const options = { extend: event.shiftKey, toggle: event.ctrlKey || event.metaKey };
      setSelection((prev) => selectFile(visibleSelection(prev, shown), paths, index, options));
      setFocusedPath(paths[index]);
    };

    const openEntry = (entry: SftpEntry) => {
      if (entry.kind === "dir" || entry.kind === "symlink") {
        onNavigate(entry.path);
        clearSelection();
      }
    };

    const onRowKey = (event: React.KeyboardEvent<HTMLLIElement>, index: number) => {
      // The menu button and its portal have their own keyboard handling.
      if (event.target !== event.currentTarget || event.altKey) return;
      const modifier = event.ctrlKey || event.metaKey;
      // ResizeObserver may not have delivered a window resize yet.
      let pageSize = 1;
      if (event.key === "PageDown" || event.key === "PageUp") {
        const height = event.currentTarget.getBoundingClientRect().height;
        if (height && viewport.current) pageSize = Math.max(1, Math.floor(viewport.current.clientHeight / height));
      }
      const next = moveFocus(event.key, index, paths.length, pageSize);
      if (next !== null) {
        event.preventDefault();
        if (next !== index) focusRow(paths[next]);
        if (!modifier || event.shiftKey) {
          const options = { extend: event.shiftKey, from: index };
          setSelection((prev) => selectFile(visibleSelection(prev, shown), paths, next, options));
        }
      } else if (event.key === "Enter") {
        event.preventDefault();
        openEntry(visible[index]);
      } else if (event.key === " ") {
        event.preventDefault();
        const options = { toggle: modifier, extend: event.shiftKey };
        setSelection((prev) => selectFile(visibleSelection(prev, shown), paths, index, options));
      } else if (event.key.toLowerCase() === "a" && modifier) {
        event.preventDefault();
        setSelection({ paths: shown, anchor: paths[index] });
      } else if (event.key === "Escape") {
        event.preventDefault();
        setSelection(emptySelection);
      }
    };

    const acceptsDrop = () => {
      const drag = peekDrag();
      return canTransfer && drag !== null && drag.scope !== scope;
    };

    const onPaneDrop = (event: React.DragEvent, targetDir: string) => {
      event.preventDefault();
      event.stopPropagation();
      setDropActive(false);
      const drag = peekDrag();
      endDrag();
      if (!canTransfer || !drag || drag.scope === scope) return;
      onRequestTransfer(drag.scope, drag.entries, targetDir);
    };

    return {
      transferLabel: canTransfer ? transferLabel : null,
      openEntry,
      selectOnly,
      setFocusedPath,
      onRowClick,
      onRowKey,
      acceptsDrop,
      onPaneDrop,
      transfer: (entry) => onRequestTransfer(scope, [entry], "__counterpart__"),
      rename: (entry) => {
        if (directory) setAction({ kind: "rename", entry, directory });
      },
      remove: (entry) => {
        if (directory) setAction({ kind: "delete", entry, directory });
      },
    };
  }, [
    canTransfer, clearSelection, directory, focusRow, onNavigate, onRequestTransfer,
    paths, scope, setFocusedPath, shown, transferLabel, viewport, visible,
  ]);

  // Drag & drop between panes -------------------------------------------------
  // The grid reads the current multi-selection only at drag start. Individual
  // rows can keep their existing menus when a different file is selected.
  const onRowDragStart = (event: React.DragEvent<HTMLUListElement>) => {
    const row = event.target instanceof Element ? event.target.closest("li[data-index]") : null;
    if (!(row instanceof HTMLLIElement) || row.parentElement !== event.currentTarget) return;
    const entry = visible[Number(row.dataset.index)];
    if (!entry) return;
    setFocusedPath(entry.path);
    let dragged = selectedEntries;
    if (!selected.has(entry.path)) {
      controls.selectOnly(entry);
      dragged = [entry];
    }
    const payload = { scope, entries: dragged };
    beginDrag(payload);
    event.dataTransfer.effectAllowed = "copy";
    try {
      event.dataTransfer.setData(LUMA_DND_TYPE, JSON.stringify(payload.entries));
    } catch {
      /* setData can throw in some environments; the module state is the source of truth */
    }
  };

  const startEditingPath = () => {
    setPathDraft(path);
    setEditingPath(true);
  };

  const segments = breadcrumbSegments(path, separator);

  // Right-click on empty pane space mirrors the header IconButton actions.
  const backgroundActions: MenuAction[] = [
    {
      label: "New folder",
      icon: <FolderPlus size={14} />,
      disabled: !directory,
      onSelect: newFolder,
    },
    {
      label: "Refresh",
      icon: <RefreshCw size={14} />,
      onSelect: () => void listing.refetch(),
    },
  ];

  return (
    <div
      ref={pane}
      className={cn(
        "@container flex min-h-0 min-w-0 flex-1 flex-col rounded-xl border bg-surface",
        dropActive ? "border-accent ring-1 ring-accent" : "border-border",
      )}
      onDragOver={(event) => {
        if (controls.acceptsDrop()) {
          event.preventDefault();
          setDropActive(true);
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDropActive(false);
      }}
      onDrop={(event) => controls.onPaneDrop(event, path)}
    >
      {/* Header ------------------------------------------------------------ */}
      <div className="flex flex-col gap-2 border-b border-border p-2.5">
        <div className="flex items-center gap-2">
          <span className="truncate text-xs font-semibold uppercase tracking-wider text-muted">
            {title}
          </span>
          {subtitle && (
            <span className="truncate text-[11px] text-muted/70">{subtitle}</span>
          )}
          <div className="flex-1" />
          {headerExtra}
        </div>

        <div className="flex items-center gap-1">
          <IconButton
            label="Up one level"
            disabled={parent === null}
            onClick={() => parent && (onNavigate(parent), clearSelection())}
          >
            <CornerLeftUp size={14} />
          </IconButton>
          <IconButton
            label="Refresh"
            onClick={() => void listing.refetch()}
          >
            <RefreshCw size={14} className={listing.isFetching ? "animate-spin" : undefined} />
          </IconButton>
          {editingPath ? (
            <input
              autoFocus
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              onBlur={() => setEditingPath(false)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  setEditingPath(false);
                  if (pathDraft.trim() && pathDraft !== path) {
                    onNavigate(pathDraft);
                    clearSelection();
                  }
                } else if (e.key === "Escape") {
                  setEditingPath(false);
                }
              }}
              aria-label="Edit path"
              className="h-7 min-w-0 flex-1 rounded-md border border-border bg-raised px-2 font-mono text-xs text-foreground outline-none focus:border-accent"
            />
          ) : (
            <div className="flex min-w-0 flex-1 items-center overflow-x-auto rounded-md bg-raised px-2 py-1 text-xs">
              {segments.map((seg, i) => (
                <span key={seg.path} className="flex shrink-0 items-center">
                  {i > 0 && <ChevronRight size={11} className="mx-0.5 text-muted/60" />}
                  <button
                    type="button"
                    onClick={() => {
                      onNavigate(seg.path);
                      clearSelection();
                    }}
                    className="max-w-40 truncate rounded px-1 py-0.5 text-muted hover:text-accent"
                  >
                    {seg.label}
                  </button>
                </span>
              ))}
            </div>
          )}
          <IconButton label="Edit path" onClick={startEditingPath}>
            <SquarePen size={13} />
          </IconButton>
          <IconButton
            label="New folder"
            disabled={!directory}
            onClick={newFolder}
          >
            <FolderPlus size={14} />
          </IconButton>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter…"
            aria-label={`Filter ${title} files`}
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-raised px-2 text-xs outline-none placeholder:text-muted focus:border-accent"
          />
          <button
            type="button"
            disabled={!canTransfer || transferableSelected.length === 0}
            title={
              !canTransfer
                ? "Connect to a host first"
                : hasDirSelected && transferableSelected.length === 0
                  ? "Directory transfer not yet supported"
                  : `${transferLabel} ${transferableSelected.length} file${transferableSelected.length === 1 ? "" : "s"}`
            }
            onClick={() =>
              onRequestTransfer(scope, transferableSelected, "__counterpart__")
            }
            className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-foreground hover:brightness-110 disabled:opacity-40"
          >
            {transferIcon}
            {transferLabel}
            {transferableSelected.length > 0 && ` (${transferableSelected.length})`}
          </button>
        </div>
        {backgroundError && (
          <div role="alert" className="flex items-center gap-2 text-xs text-danger">
            <span className="min-w-0 flex-1 break-words">{backgroundError}</span>
            <button type="button" onClick={() => setBackgroundError(null)}>Dismiss</button>
          </div>
        )}
        {hasDirSelected && (
          <p className="text-[10px] text-muted/80">
            Directory transfer is not yet supported — folders in the selection are
            skipped.
          </p>
        )}
      </div>

      {/* Column header ----------------------------------------------------- */}
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted/70">
        <span className="min-w-0 flex-1">Name</span>
        <span className="w-20 text-right">Size</span>
        <span className="hidden w-40 text-right @min-[28rem]:block">Modified</span>
        {scope === "remote" && (
          <span className="hidden w-24 text-right @min-[35rem]:block">Perms</span>
        )}
        <span className="w-6" />
      </div>

      {/* Body -------------------------------------------------------------- */}
      <ContextMenu actions={backgroundActions} minWidth="min-w-36">
      <div ref={viewport} onScroll={measure} className="min-h-0 flex-1 overflow-y-auto">
        {listing.isLoading ? (
          <PaneMessage>Loading…</PaneMessage>
        ) : listing.isError ? (
          <PaneMessage tone="danger">
            <AlertTriangle size={18} className="mb-1" />
            {parseLumaError(listing.error).message}
            <button
              type="button"
              onClick={() => void listing.refetch()}
              className="mt-2 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:border-accent"
            >
              Retry
            </button>
          </PaneMessage>
        ) : visible.length === 0 ? (
          <PaneMessage>{filter ? "No matching entries." : "This folder is empty."}</PaneMessage>
        ) : (
          <ul
            ref={grid}
            className="relative"
            style={{ height: fileOffset(visible.length) }}
            role="grid"
            aria-label={`${title} files`}
            aria-rowcount={visible.length}
            aria-multiselectable="true"
            onDragStart={onRowDragStart}
          >
            {indexes.map((index) => {
              const entry = visible[index];
              return (
                <FileRow
                  key={entry.path}
                  entry={entry}
                  index={index}
                  scope={scope}
                  isSelected={selected.has(entry.path)}
                  tabIndex={tabStop === index ? 0 : -1}
                  controls={controls}
                />
              );
            })}
          </ul>
        )}
      </div>
      </ContextMenu>

      {/* Footer summary ---------------------------------------------------- */}
      <div className="flex items-center justify-between border-t border-border px-3 py-1.5 text-[10px] text-muted">
        <span>
          {visible.length !== entries.length && `${visible.length.toLocaleString()} of `}
          {entries.length.toLocaleString()} item{entries.length === 1 ? "" : "s"}
        </span>
        {selectedEntries.length > 0 && <span>{selectedEntries.length} selected</span>}
      </div>

      {action && (
        <FileActionDialog
          action={action}
          separator={separator}
          sessionId={sessionId}
          onDismiss={() => setAction(null)}
          onBackgroundError={setBackgroundError}
        />
      )}
    </div>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-raised text-muted hover:border-accent hover:text-accent disabled:opacity-40 disabled:hover:border-border disabled:hover:text-muted"
    >
      {children}
    </button>
  );
}

function PaneMessage({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "danger";
}) {
  return (
    <div
      className={cn(
        "flex h-full flex-col items-center justify-center px-4 py-10 text-center text-xs",
        tone === "danger" ? "text-danger" : "text-muted",
      )}
    >
      {children}
    </div>
  );
}
