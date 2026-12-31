/**
 * Late shell, host and snippet results can insert rows above the selection.
 * A missing selection stays empty until the user navigates or edits the query.
 */
export function commandIndex(commands: readonly { id: string }[], selected: string | null) {
  if (selected === null) return commands.length ? 0 : -1;
  return commands.findIndex((command) => command.id === selected);
}

export function moveCommand(key: string, index: number, count: number): number | undefined {
  if (!count) return;
  switch (key) {
    case "ArrowDown": return Math.min(index + 1, count - 1);
    case "ArrowUp": return index < 0 ? count - 1 : Math.max(0, index - 1);
    case "Home": return 0;
    case "End": return count - 1;
  }
}
