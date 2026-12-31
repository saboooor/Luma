import { useRef } from "react";
import type {
  PaneNode,
  SplitDirection,
  TerminalSession,
  WorkspaceTab,
} from "../../types";
import { useSessionStore } from "../../stores/sessionStore";
import { PaneView } from "./PaneView";
import { dividerRange, resizePair } from "./paneTree";

/*
 * Renders a tab's split tree. Splits become flex containers whose children are
 * weighted by their size (flex-grow), separated by draggable dividers that
 * resize the two adjacent panes. Leaf nodes render a PaneView.
 */
export function PaneTreeView({
  tab,
  sessions,
}: {
  tab: WorkspaceTab;
  sessions: TerminalSession[];
}) {
  const leafCount = countLeaves(tab.root);
  return (
    <div className="h-full w-full p-1">
      <PaneNodeView
        node={tab.root}
        tab={tab}
        sessions={sessions}
        multiPane={leafCount > 1}
      />
    </div>
  );
}

function countLeaves(node: PaneNode): number {
  return node.kind === "leaf"
    ? 1
    : node.children.reduce((sum, child) => sum + countLeaves(child), 0);
}

function PaneNodeView({
  node,
  tab,
  sessions,
  multiPane,
}: {
  node: PaneNode;
  tab: WorkspaceTab;
  sessions: TerminalSession[];
  multiPane: boolean;
}) {
  const focusPane = useSessionStore((s) => s.focusPane);

  if (node.kind === "leaf") {
    const session = sessions.find((s) => s.id === node.sessionId);
    if (!session) return null;
    return (
      <PaneView
        session={session}
        focused={tab.activePaneId === node.id}
        showFocusRing={multiPane}
        onFocus={() => focusPane(tab.id, node.id)}
      />
    );
  }

  const isRow = node.direction === "row";
  return (
    <div
      className={isRow ? "flex h-full w-full flex-row" : "flex h-full w-full flex-col"}
    >
      {node.children.map((child, index) => (
        <div key={child.id} className="contents">
          <div
            className="relative min-h-0 min-w-0"
            style={{ flexGrow: node.sizes[index] ?? 1, flexBasis: 0 }}
          >
            <PaneNodeView
              node={child}
              tab={tab}
              sessions={sessions}
              multiPane={multiPane}
            />
          </div>
          {index < node.children.length - 1 && (
            <Divider
              direction={node.direction}
              tabId={tab.id}
              splitId={node.id}
              sizes={node.sizes}
              index={index}
            />
          )}
        </div>
      ))}
    </div>
  );
}

function Divider({
  direction,
  tabId,
  splitId,
  sizes,
  index,
}: {
  direction: SplitDirection;
  tabId: string;
  splitId: string;
  sizes: number[];
  index: number;
}) {
  const resizeSplit = useSessionStore((s) => s.resizeSplit);
  const isRow = direction === "row";
  const { pair, min, max } = dividerRange(sizes, index);
  const drag = useRef<{
    pointerId: number;
    position: number;
    pixels: number;
    sizes: number[];
  } | null>(null);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const bar = event.currentTarget;
    const container = bar.parentElement?.parentElement;
    if (!container) return;
    const extent = (node: HTMLElement) => isRow ? node.clientWidth : node.clientHeight;
    const pixels = extent(container) - extent(bar) * (sizes.length - 1);
    if (pixels <= 0) return;
    event.preventDefault();
    bar.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      position: isRow ? event.clientX : event.clientY,
      pixels,
      sizes,
    };
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || event.pointerId !== start.pointerId || start.sizes.length !== sizes.length) return;
    const position = isRow ? event.clientX : event.clientY;
    const first = start.sizes[index] + ((position - start.position) / start.pixels) * 100;
    resizeSplit(tabId, splitId, resizePair(start.sizes, index, first));
  };

  const stopDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = pair * (event.shiftKey ? 0.1 : 0.02);
    let next: number;
    switch (event.key) {
      case isRow ? "ArrowLeft" : "ArrowUp":
        next = sizes[index] - step;
        break;
      case isRow ? "ArrowRight" : "ArrowDown":
        next = sizes[index] + step;
        break;
      case "Home":
        next = min;
        break;
      case "End":
        next = max;
        break;
      default:
        return;
    }
    event.preventDefault();
    resizeSplit(tabId, splitId, resizePair(sizes, index, next));
  };

  const percent = (value: number) => Math.round((value / pair) * 100);
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-valuemin={percent(min)}
      aria-valuemax={percent(max)}
      aria-valuenow={percent(sizes[index])}
      aria-orientation={isRow ? "vertical" : "horizontal"}
      aria-label="Resize panes"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stopDrag}
      onPointerCancel={stopDrag}
      onLostPointerCapture={stopDrag}
      onKeyDown={onKeyDown}
      className={
        isRow
          ? "group relative w-1 shrink-0 touch-none cursor-col-resize"
          : "group relative h-1 shrink-0 touch-none cursor-row-resize"
      }
    >
      <span
        className={
          isRow
            ? "absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-accent"
            : "absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-border transition-colors group-hover:bg-accent"
        }
      />
    </div>
  );
}
