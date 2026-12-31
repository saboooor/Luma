import type {
  PaneNode,
  RestoreDescriptor,
  SplitDirection,
  TerminalSession,
  WorkspaceTab,
} from "../../types";
import { SERIAL_BAUD_MAX, SERIAL_BAUD_MIN } from "../../lib/serial.ts";
import { normalizeSplitSizes } from "./paneTree.ts";

/*
 * Versioned, metadata-only snapshot of the workspace: every tab, its split-pane
 * layout (structure + sizes), and each pane's RestoreDescriptor (how to
 * re-spawn it). Terminal bytes and scrollback are NEVER captured — restore
 * re-runs the descriptor from scratch. Because the snapshot is written
 * continuously (debounced), an unexpected crash simply leaves the latest
 * snapshot on disk, which is restored on the next launch (that is the crash
 * recovery).
 */

/** A pane-tree leaf carries its RestoreDescriptor instead of a live sessionId. */
export type SnapshotPaneNode =
  | { kind: "leaf"; restore: RestoreDescriptor }
  | {
      kind: "split";
      direction: SplitDirection;
      children: SnapshotPaneNode[];
      sizes: number[];
    };

export type SnapshotTab = {
  root: SnapshotPaneNode;
  /** Position among the saved leaves. Version 1 saves without it open on the first pane. */
  activePaneIndex?: number;
};

export type WorkspaceSnapshot = {
  version: 1;
  tabs: SnapshotTab[];
  activeTabIndex: number;
};

const SNAPSHOT_VERSION = 1 as const;

/**
 * Convert a live pane tree into its snapshot form. Leaves whose session has no
 * restore descriptor are dropped and their splits collapse (mirrors removeLeaf
 * so the remaining layout stays valid). Returns null when the whole subtree has
 * nothing restorable.
 */
function serializeNode(
  node: PaneNode,
  describe: (leaf: Extract<PaneNode, { kind: "leaf" }>) => RestoreDescriptor | undefined,
): SnapshotPaneNode | null {
  if (node.kind === "leaf") {
    const restore = describe(node);
    return restore ? { kind: "leaf", restore } : null;
  }

  const children: SnapshotPaneNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, i) => {
    const serialized = serializeNode(child, describe);
    if (serialized) {
      children.push(serialized);
      sizes.push(node.sizes[i]);
    }
  });

  if (children.length === 0) return null;
  if (children.length === 1) return children[0];

  return {
    kind: "split",
    direction: node.direction,
    children,
    sizes: normalizeSplitSizes(sizes),
  };
}

/** Serialize the workspace (tabs + active tab + each pane's restore descriptor)
 * into a versioned snapshot. Reads only the slices that matter, so writing it
 * back can never rewrite terminal content. */
export function serializeWorkspace(
  tabs: WorkspaceTab[],
  sessions: TerminalSession[],
  activeTabId: string | null,
): WorkspaceSnapshot {
  const descriptors = new Map(sessions.map((session) => [session.id, session.restore]));
  const snapTabs: SnapshotTab[] = [];
  let activeTabIndex = 0;
  for (const tab of tabs) {
    let savedPanes = 0;
    let activePaneIndex = 0;
    const root = serializeNode(tab.root, (leaf) => {
      const restore = descriptors.get(leaf.sessionId);
      if (restore) {
        if (leaf.id === tab.activePaneId) activePaneIndex = savedPanes;
        savedPanes++;
      }
      return restore;
    });
    if (!root) continue;
    if (tab.id === activeTabId) activeTabIndex = snapTabs.length;
    snapTabs.push({ root, activePaneIndex });
  }
  return { version: SNAPSHOT_VERSION, tabs: snapTabs, activeTabIndex };
}

// --- Validation (first-run / corrupt snapshots must fail closed) ---

function isRestoreDescriptor(value: unknown): value is RestoreDescriptor {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "local") {
    const ref = (value as { ref?: unknown }).ref;
    if (ref === undefined) return true;
    if (!ref || typeof ref !== "object") return false;
    const shell = ref as Record<string, unknown>;
    return (
      (shell.kind === "shell" || shell.kind === "profile") &&
      typeof shell.id === "string" &&
      shell.id.trim() !== ""
    );
  }
  if (kind === "ssh") {
    // hostId is required; the display strings are optional so pre-existing
    // snapshots (hostId only) still validate. When present they must be strings.
    const ssh = value as { hostId?: unknown; title?: unknown; connectionTarget?: unknown };
    if (typeof ssh.hostId !== "string") return false;
    if (ssh.title !== undefined && typeof ssh.title !== "string") return false;
    if (ssh.connectionTarget !== undefined && typeof ssh.connectionTarget !== "string") {
      return false;
    }
    return true;
  }
  if (kind === "serial") {
    const config = (value as { config?: unknown }).config;
    if (!config || typeof config !== "object") return false;
    const { path, baudRate, dataBits, parity, stopBits, flowControl } =
      config as Record<string, unknown>;
    return (
      typeof path === "string" && path.trim() !== "" &&
      typeof baudRate === "number" && Number.isInteger(baudRate) &&
      baudRate >= SERIAL_BAUD_MIN && baudRate <= SERIAL_BAUD_MAX &&
      (dataBits === undefined || dataBits === 5 || dataBits === 6 || dataBits === 7 || dataBits === 8) &&
      (parity === undefined || parity === "none" || parity === "odd" || parity === "even") &&
      (stopBits === undefined || stopBits === 1 || stopBits === 2) &&
      (flowControl === undefined || flowControl === "none" || flowControl === "software" || flowControl === "hardware")
    );
  }
  return false;
}

function parseNode(value: unknown): SnapshotPaneNode | null {
  if (!value || typeof value !== "object") return null;
  const node = value as Record<string, unknown>;
  if (node.kind === "leaf" && isRestoreDescriptor(node.restore)) {
    return { kind: "leaf", restore: node.restore };
  }
  if (
    node.kind !== "split" ||
    (node.direction !== "row" && node.direction !== "column") ||
    !Array.isArray(node.children) ||
    node.children.length === 0
  ) return null;

  const children: SnapshotPaneNode[] = [];
  for (const child of node.children) {
    const parsed = parseNode(child);
    if (!parsed) return null;
    children.push(parsed);
  }
  if (children.length === 1) return children[0];
  return {
    kind: "split",
    direction: node.direction,
    children,
    sizes: normalizeSplitSizes(Array.isArray(node.sizes) ? node.sizes : [], children.length),
  };
}

function paneCount(node: SnapshotPaneNode): number {
  return node.kind === "leaf" ? 1 : node.children.reduce((sum, child) => sum + paneCount(child), 0);
}

function selectedIndex(value: unknown, length: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < length
    ? value
    : 0;
}

/** Parse a raw settings value into a validated snapshot, or null when it is
 * absent, the wrong version, or malformed. Never throws. */
export function parseSnapshot(raw: unknown): WorkspaceSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as {
    version?: unknown;
    tabs?: unknown;
    activeTabIndex?: unknown;
  };
  if (record.version !== SNAPSHOT_VERSION || !Array.isArray(record.tabs)) {
    return null;
  }
  const tabs: SnapshotTab[] = [];
  for (const tab of record.tabs) {
    const root = parseNode(tab?.root);
    if (!root) return null;
    tabs.push({ root, activePaneIndex: selectedIndex(tab.activePaneIndex, paneCount(root)) });
  }
  const activeTabIndex = selectedIndex(record.activeTabIndex, tabs.length);
  return { version: SNAPSHOT_VERSION, tabs, activeTabIndex };
}
