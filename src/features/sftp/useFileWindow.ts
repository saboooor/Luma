import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

// Fixed single-line rows scale with the UI font. The viewport measurement
// below reads the actual CSS pixel height, including non-default font sizes.
export const fileOffset = (rows: number) => (rows * 2.5) + "rem";
const OVERSCAN = 6;

export function useFileWindow(paths: string[], directory: string | undefined, filter: string) {
  const viewport = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const [range, setRange] = useState({ first: 0, end: 24 });
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const tabStop = useMemo(
    () => focusedPath === null ? 0 : Math.max(0, paths.indexOf(focusedPath)),
    [paths, focusedPath],
  );
  const count = paths.length;

  const measure = useCallback(() => {
    const body = viewport.current;
    if (!body || !grid.current || !count) return;
    const height = grid.current.getBoundingClientRect().height;
    if (!height) return;
    const row = height / count;
    // Elastic scrolling can briefly go past either edge in WebKit.
    const top = Math.max(0, Math.min(body.scrollTop, height - body.clientHeight));
    const first = Math.max(0, Math.floor(top / row) - OVERSCAN);
    const end = Math.min(count, Math.ceil((top + body.clientHeight) / row) + OVERSCAN);
    setRange((old) => (old.first === first && old.end === end ? old : { first, end }));
  }, [count]);

  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [directory, filter]);

  useLayoutEffect(() => {
    const body = viewport.current;
    if (!body || !grid.current) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    observer.observe(grid.current);
    return () => observer.disconnect();
  }, [directory, filter, measure]);

  // Keep the tab stop mounted even when it scrolls out of view. This also
  // keeps the menu trigger alive so Radix can restore focus on dismissal.
  const indexes: number[] = [];
  if (tabStop < range.first && tabStop < count) indexes.push(tabStop);
  for (let i = range.first; i < Math.min(count, range.end); i++) indexes.push(i);
  if (tabStop >= range.end && tabStop < count) indexes.push(tabStop);

  const pendingFocus = useRef(false);
  const focusRow = useCallback((path: string) => {
    pendingFocus.current = true;
    setFocusedPath(path);
  }, []);

  // A long jump (e.g. End) first mounts the destination, then focuses it
  // before the next paint. A regular scroll must never steal focus.
  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    const row = grid.current?.querySelector<HTMLElement>('[role="row"][tabindex="0"]');
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    measure();
  }, [focusedPath, measure]);

  return { viewport, grid, measure, indexes, tabStop, setFocusedPath, focusRow };
}
