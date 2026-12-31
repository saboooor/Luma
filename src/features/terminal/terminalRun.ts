/** One launch owns its input, including characters typed before the backend
 * answers. A new launch always gets a new queue, even in the same pane. */
export function createTerminalRun(
  write: (id: string, data: string) => Promise<void>,
  onWriteFailure: () => void,
) {
  const pending: string[] = [];
  let backendId: string | null = null;
  let ended = false;
  let writing = false;

  async function flush(id: string) {
    writing = true;
    try {
      while (!ended && pending.length) {
        await write(id, pending.shift()!);
      }
    } catch {
      // Sending the remainder (especially Enter) after a failed prefix could
      // run a partial command. Let the user inspect the prompt before retrying.
      pending.length = 0;
      if (!ended) onWriteFailure();
    } finally {
      writing = false;
    }
  }

  return {
    // A restart can reuse a pane ID, but must never inherit a pending prompt.
    token: Symbol("terminal run"),
    get backendId() { return backendId; },
    get ended() { return ended; },
    attach(id: string): boolean {
      if (ended || backendId !== null) return false;
      backendId = id;
      if (pending.length) void flush(id);
      return true;
    },
    send(data: string) {
      if (ended || !data) return;
      pending.push(data);
      if (backendId !== null && !writing) void flush(backendId);
    },
    end(): string | null {
      ended = true;
      pending.length = 0;
      const id = backendId;
      backendId = null;
      return id;
    },
  };
}
