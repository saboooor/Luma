import { memo } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { File as FileIcon, FileText, Folder, Link2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { ContextMenu, type MenuAction } from "../../components/ContextMenu";
import { formatBytes, formatModified, formatPermissions, type SftpEntry } from "../../lib/sftp";
import { cn } from "../../lib/utils";
import { endDrag, type PaneScope } from "./dragState";
import { fileOffset } from "./useFileWindow";

function KindIcon({ kind }: { kind: SftpEntry["kind"] }) {
  if (kind === "dir") return <Folder size={15} className="text-accent" />;
  if (kind === "symlink") return <Link2 size={15} className="text-amber-400" />;
  if (kind === "file") return <FileText size={15} className="text-muted" />;
  return <FileIcon size={15} className="text-muted" />;
}

export type FileControls = {
  transferLabel: string | null;
  openEntry: (entry: SftpEntry) => void;
  selectOnly: (entry: SftpEntry) => void;
  setFocusedPath: (path: string) => void;
  onRowClick: (event: React.MouseEvent, index: number) => void;
  onRowKey: (event: React.KeyboardEvent<HTMLLIElement>, index: number) => void;
  acceptsDrop: () => boolean;
  onPaneDrop: (event: React.DragEvent, target: string) => void;
  transfer: (entry: SftpEntry) => void;
  rename: (entry: SftpEntry) => void;
  remove: (entry: SftpEntry) => void;
};

type FileRowProps = {
  entry: SftpEntry;
  index: number;
  scope: PaneScope;
  isSelected: boolean;
  tabIndex: number;
  controls: FileControls;
};

/** Keep existing row menus mounted as the visible window moves. */
export const FileRow = memo(function FileRow({
  entry, index, scope, isSelected, tabIndex, controls,
}: FileRowProps) {
  const {
    transferLabel, openEntry, selectOnly, setFocusedPath,
    onRowClick, onRowKey, acceptsDrop, onPaneDrop,
  } = controls;
  const modified = formatModified(entry.modifiedAt);
  const actions: MenuAction[] = [];
  if (entry.kind !== "dir" && transferLabel) {
    actions.push({ label: transferLabel, onSelect: () => controls.transfer(entry) });
  }
  if (entry.kind === "dir" || entry.kind === "symlink") {
    actions.push({
      label: "Open",
      icon: <Folder size={14} />,
      onSelect: () => openEntry(entry),
    });
  }
  actions.push(
    { label: "Rename", icon: <Pencil size={14} />, onSelect: () => controls.rename(entry) },
    { separator: true },
    { label: "Delete", icon: <Trash2 size={14} />, destructive: true, onSelect: () => controls.remove(entry) },
  );

  return (
    <ContextMenu
      actions={actions}
      minWidth="min-w-36"
      onOpenChange={(open) => {
        if (open) setFocusedPath(entry.path);
        if (open && !isSelected) selectOnly(entry);
      }}
    >
      <li
        role="row"
        data-index={index}
        aria-rowindex={index + 1}
        style={{ top: fileOffset(index), height: fileOffset(1) }}
        aria-selected={isSelected}
        tabIndex={tabIndex}
        onFocus={() => setFocusedPath(entry.path)}
        draggable
        // Stop the native contextmenu from also reaching the pane
        // background menu wrapping the body.
        onContextMenu={(e) => e.stopPropagation()}
        onDragEnd={endDrag}
        onDragOver={(e) => {
          if (entry.kind === "dir" && acceptsDrop()) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
        onDrop={(e) => {
          if (entry.kind === "dir") onPaneDrop(e, entry.path);
        }}
        onClick={(e) => onRowClick(e, index)}
        onDoubleClick={(e) => {
          if (!(e.target instanceof Element && e.target.closest("button"))) openEntry(entry);
        }}
        onKeyDown={(e) => onRowKey(e, index)}
        className={cn(
          "absolute inset-x-0 flex cursor-default items-center gap-2 px-3 text-xs outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent",
          isSelected
            ? "bg-accent/15 text-foreground"
            : "text-foreground/90 hover:bg-raised focus-visible:bg-raised",
        )}
      >
        <span role="gridcell" className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0">
            <KindIcon kind={entry.kind} />
          </span>
          <span title={entry.name} className="truncate">{entry.name}</span>
        </span>
        <span role="gridcell" className="w-20 shrink-0 text-right text-muted">
          {entry.kind === "dir" ? "—" : formatBytes(entry.size)}
        </span>
        <span role="gridcell" title={modified} className="hidden w-40 shrink-0 truncate text-right text-muted @min-[28rem]:block">
          {modified}
        </span>
        {scope === "remote" && (
          <span role="gridcell" className="hidden w-24 shrink-0 truncate text-right font-mono text-[10px] text-muted @min-[35rem]:block">
            {formatPermissions(entry.permissions)}
          </span>
        )}
        <span role="gridcell" className="w-6 shrink-0">
          <RowMenu entry={entry} actions={actions} tabIndex={tabIndex} />
        </span>
      </li>
    </ContextMenu>
  );
});

function RowMenu({
  entry,
  actions,
  tabIndex,
}: {
  entry: SftpEntry;
  actions: MenuAction[];
  tabIndex: number;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          tabIndex={tabIndex}
          aria-label={`${entry.name} actions`}
          onClick={(e) => e.stopPropagation()}
          className="flex h-6 w-6 items-center justify-center rounded text-muted hover:text-foreground"
        >
          <MoreHorizontal size={14} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          onCloseAutoFocus={(event) => {
            // A late menu dismissal can steal focus back from a newly opened
            // dialog or the row that has already regained keyboard focus.
            if (document.activeElement?.closest('[role="dialog"], [role="row"]')) {
              event.preventDefault();
            }
          }}
          className="z-50 min-w-36 rounded-lg border border-border bg-raised p-1 text-sm shadow-glow"
        >
          {actions.map((action, index) =>
            "separator" in action && action.separator ? (
              <DropdownMenu.Separator
                key={`sep-${index}`}
                className="my-1 h-px bg-border"
              />
            ) : (
              <MenuItem
                key={action.label}
                icon={action.icon}
                destructive={action.destructive}
                onSelect={action.onSelect}
              >
                {action.label}
              </MenuItem>
            ),
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function MenuItem({
  icon,
  children,
  onSelect,
  destructive,
}: {
  icon?: React.ReactNode;
  children: React.ReactNode;
  onSelect: () => void;
  destructive?: boolean;
}) {
  return (
    <DropdownMenu.Item
      onSelect={onSelect}
      className={cn(
        "flex cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 outline-none data-[highlighted]:bg-surface",
        destructive
          ? "text-danger data-[highlighted]:text-danger"
          : "data-[highlighted]:text-accent",
      )}
    >
      {icon}
      {children}
    </DropdownMenu.Item>
  );
}
