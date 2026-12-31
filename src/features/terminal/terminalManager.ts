import type { Terminal, ITheme } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import { openUrl } from "@tauri-apps/plugin-opener";

import {
  killPty,
  resizePty,
  spawnPty,
  writePty,
  type ShellRef,
} from "../../lib/terminal";
import { createTerminalRun } from "./terminalRun";
import { highlightLimit, startSearch, type SearchResult } from "./terminalSearch";
import { spawnSsh, type SshRemoteOsId } from "../../lib/ssh";
import {
  killSerial,
  spawnSerial,
  writeSerial,
  type SerialConfig,
} from "../../lib/serial";

/** What a managed session should launch. Local shells resolve a ShellRef;
 * SSH sessions send only a hostId (the backend owns the connection details);
 * serial sessions carry their full port config (the backend has no host record).
 */
export type SpawnDescriptor =
  | { kind: "local"; ref: ShellRef | undefined }
  | { kind: "ssh"; hostId: string }
  | { kind: "serial"; config: SerialConfig };

/** Write keyboard input to a backend session, routing serial sessions to the
 * serial command and everything else (local + ssh) to the shared PTY command. */
function writeBackend(
  descriptor: SpawnDescriptor,
  backendId: string,
  data: string,
): Promise<void> {
  return descriptor.kind === "serial"
    ? writeSerial(backendId, data)
    : writePty(backendId, data);
}

/** Kill a backend session, routing serial sessions to the serial command. */
function killBackend(
  descriptor: SpawnDescriptor,
  backendId: string,
): Promise<void> {
  return descriptor.kind === "serial"
    ? killSerial(backendId)
    : killPty(backendId);
}

/** Normalized exit info delivered to the session store. `errorCategory` is only
 * populated for SSH failures; local shells report a plain exit code. */
export type SessionExit = {
  code: number | null;
  errorCategory?: string | null;
  errorMessage?: string | null;
};

/** Normalized spawn result across local and SSH backends. */
export type ManagedSpawnResult = { sessionId: string; title: string };

/*
 * Owns every xterm.js instance and its backend PTY session, entirely outside
 * React. React components only mount/unmount host elements and read session
 * metadata from the session store; terminal bytes never touch React state.
 */

const DARK_THEME: ITheme = {
  background: "#0b0e14",
  foreground: "#e6eaf2",
  cursor: "#4cc9f0",
  cursorAccent: "#0b0e14",
  selectionBackground: "rgba(76, 201, 240, 0.30)",
  black: "#1c2230",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#4cc9f0",
  white: "#cdd6e4",
  brightBlack: "#566072",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#ffffff",
};

const LIGHT_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#1c2433",
  cursor: "#0e7ea8",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(14, 126, 168, 0.20)",
  black: "#1c2433",
  red: "#b91c1c",
  green: "#15803d",
  yellow: "#a16207",
  blue: "#1d4ed8",
  magenta: "#7e22ce",
  cyan: "#0e7ea8",
  white: "#94a3b8",
  brightBlack: "#475569",
  brightRed: "#dc2626",
  brightGreen: "#16a34a",
  brightYellow: "#ca8a04",
  brightBlue: "#2563eb",
  brightMagenta: "#9333ea",
  brightCyan: "#0891b2",
  brightWhite: "#e2e8f0",
};

const FONT_FAMILY =
  '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", monospace';

type SessionCallbacks = {
  isOpen: () => boolean;
  shouldFocus: () => boolean;
  onTitle: (title: string) => void;
  onExit: (exit: SessionExit) => void;
  onWriteFailure: () => void;
  onSearchRequested: () => void;
  onSshAuthenticated: () => void;
  /* Only the interactive credential prompt (password / private-key passphrase)
   * is scraped from the PTY. Host-key trust is handled by an explicit backend
   * preflight in the session store BEFORE spawn (StrictHostKeyChecking=yes means
   * OpenSSH never prints an interactive host-key prompt), so there is no
   * "host-key" variant here. */
  onSshPrompt: (prompt: { type: "credential"; label: string }) => void;
  onSshProgress: (stage: "starting" | "network" | "host-key" | "authentication" | "ready") => void;
  onSshIssue: (message: string) => void;
  /** Detected remote OS for an authenticated SSH session (drives the tab distro
   * logo). Metadata only — never terminal bytes. */
  onRemoteOs: (osId: SshRemoteOsId, prettyName: string | null) => void;
};

type ManagedSession = {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  run: ReturnType<typeof createTerminalRun>;
  draining: boolean;
  descriptor: SpawnDescriptor;
  callbacks: SessionCallbacks;
  disposed: boolean;
  sshTranscript: string;
  lastPromptSignature: string;
  sshStage: "starting" | "network" | "host-key" | "authentication" | "ready";
  sshIssueReported: boolean;
  sshFinalizing: boolean;
  resizeTimer: ReturnType<typeof window.setTimeout> | null;
};

// Split-pane and window drags can produce dozens of xterm sizes per second.
// Sending every intermediate size makes remote prompt themes redraw repeatedly
// and asynchronous IPC calls can arrive out of order. Keep xterm responsive,
// but notify the backing PTY only after the layout has briefly settled.
const BACKEND_RESIZE_DEBOUNCE_MS = 100;

type ManagerConfig = {
  fontSize: number;
  scrollback: number;
  defaultShell?: ShellRef;
  theme: "dark" | "light";
};

const sessions = new Map<string, ManagedSession>();
// A pane can mount before its asynchronous backend/session setup has created
// the xterm instance. Remember that host so createSession can complete the
// initial attachment instead of requiring a tab/view switch to remount it.
const pendingHosts = new Map<string, HTMLElement>();

let config: ManagerConfig = {
  fontSize: 14,
  scrollback: 5000,
  defaultShell: undefined,
  theme: "dark",
};

function isMac(): boolean {
  return navigator.userAgent.includes("Mac");
}

function currentTheme(): ITheme {
  return config.theme === "light" ? LIGHT_THEME : DARK_THEME;
}

async function loadWebgl(term: Terminal): Promise<void> {
  try {
    const { WebglAddon } = await import("@xterm/addon-webgl");
    const addon = new WebglAddon();
    addon.onContextLoss(() => addon.dispose());
    term.loadAddon(addon);
  } catch {
    // Canvas renderer fallback is fine.
  }
}

function installKeyHandlers(session: ManagedSession): void {
  const { term } = session;
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const mod = isMac() ? event.metaKey : event.ctrlKey;

    // Copy on plain Ctrl+C only when text is selected (Windows Terminal
    // behavior); otherwise let it through as SIGINT.
    if (event.ctrlKey && !event.shiftKey && event.code === "KeyC" && term.hasSelection()) {
      void navigator.clipboard.writeText(term.getSelection());
      term.clearSelection();
      return false;
    }
    if (mod && event.shiftKey && event.code === "KeyC") {
      const selection = term.getSelection();
      if (selection) void navigator.clipboard.writeText(selection);
      return false;
    }
    if (mod && event.shiftKey && event.code === "KeyV") {
      pasteClipboard(session);
      return false;
    }
    if (mod && event.shiftKey && event.code === "KeyF") {
      session.callbacks.onSearchRequested();
      return false;
    }
    // App-level chords (new tab, split, close pane, command palette) must not
    // reach the shell. Returning false lets the event bubble to the global
    // window handler in Layout without inserting anything at the prompt.
    if (
      mod &&
      event.shiftKey &&
      ["KeyT", "KeyD", "KeyE", "KeyW", "KeyP"].includes(event.code)
    ) {
      return false;
    }
    // Workspace tab switching, handled by the global window handler in Layout.
    if (event.ctrlKey && event.code === "Tab") {
      return false;
    }
    if (mod && (event.code === "PageUp" || event.code === "PageDown")) {
      return false;
    }
    return true;
  });
}

function newRun(descriptor: SpawnDescriptor, callbacks: SessionCallbacks) {
  return createTerminalRun(
    (id, data) => writeBackend(descriptor, id, data),
    callbacks.onWriteFailure,
  );
}

function cancelResize(session: ManagedSession) {
  if (session.resizeTimer !== null) {
    window.clearTimeout(session.resizeTimer);
    session.resizeTimer = null;
  }
}

function scheduleResize(session: ManagedSession) {
  const { run, term } = session;
  if (!run.backendId || session.descriptor.kind === "serial") return;
  cancelResize(session);
  session.resizeTimer = window.setTimeout(() => {
    session.resizeTimer = null;
    if (!run.backendId) return;
    // A process can exit between measuring its pane and the IPC call.
    void resizePty(run.backendId, term.cols, term.rows).catch(() => {});
  }, BACKEND_RESIZE_DEBOUNCE_MS);
}

function pasteClipboard(session: ManagedSession) {
  const { run } = session;
  if (run.ended) return;
  void navigator.clipboard.readText().then((text) => {
    if (text && !run.ended) session.term.paste(text);
  }).catch(() => {});
}

async function spawnBackend(session: ManagedSession): Promise<ManagedSpawnResult | null> {
  const { term, descriptor, run } = session;
  const { cols, rows } = term;
  if (descriptor.kind === "ssh") {
    session.sshTranscript = "";
    session.lastPromptSignature = "";
    session.sshStage = "starting";
    session.sshIssueReported = false;
    session.sshFinalizing = false;
  }

  const handleData = (data: Uint8Array | string) => {
    // Preserve any final output still in transit for this pane, but never
    // feed a previous launch's output to its replacement.
    if (session.disposed || session.run !== run) return;
    term.write(data);
    if (run.ended || descriptor.kind !== "ssh") return;
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    session.sshTranscript = (session.sshTranscript + text).slice(-16_384);
    const readableTranscript = session.sshTranscript
      .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "");
    const reportStage = (stage: ManagedSession["sshStage"]) => {
      if (session.sshStage === stage) return;
      session.sshStage = stage;
      session.callbacks.onSshProgress(stage);
    };
    if (/__LUMA_SSH_AUTHENTICATED__/.test(readableTranscript)) reportStage("authentication");
    if (!session.sshIssueReported && /Load key [^\r\n]+: invalid format/i.test(readableTranscript)) {
      session.sshIssueReported = true;
      session.callbacks.onSshIssue("The selected identity's private key is not in a format OpenSSH can read. Re-save it as an OpenSSH or PEM private key.");
    }
    if (!session.sshFinalizing && /__LUMA_SSH_AUTHENTICATED__/.test(readableTranscript)) {
      session.sshFinalizing = true;
      // Keep the overlay visible until the local authentication marker settles,
      // then reveal a clean terminal and ask the remote shell to redraw.
      window.setTimeout(() => {
        if (run.ended) return;
        session.sshTranscript = "";
        session.lastPromptSignature = "";
        term.clear();
        run.send("\r");
        session.callbacks.onSshAuthenticated();
      }, 750);
      return;
    }
    // Host-key trust is resolved by the store's backend preflight before spawn;
    // OpenSSH (StrictHostKeyChecking=yes) never prints an interactive host-key
    // prompt here, so we only scrape interactive credential prompts.
    const credentialMatches = [...readableTranscript.matchAll(/(?:Enter passphrase for key '[^']+'|password):\s*/gi)];
    const credentialMatch = credentialMatches[credentialMatches.length - 1];
    if (credentialMatch) {
      const label = credentialMatch[0].toLowerCase().includes("passphrase") ? "Private key passphrase" : "Password";
      const signature = `credential:${credentialMatch[0]}`;
      if (signature !== session.lastPromptSignature) {
        session.lastPromptSignature = signature;
        session.callbacks.onSshPrompt({ type: "credential", label });
      }
    }
  };

  let sawExit = false;
  const handleExit = (exit: SessionExit) => {
    sawExit = true;
    if (run.ended) return;
    cancelResize(session);
    run.end();
    session.callbacks.onExit(exit);
  };

  let result: ManagedSpawnResult;
  try {
    if (descriptor.kind === "serial") {
      const spawned = await spawnSerial(descriptor.config, handleData, (code) => handleExit({ code }));
      result = { sessionId: spawned.sessionId, title: spawned.portName };
    } else if (descriptor.kind === "ssh") {
      const spawned = await spawnSsh(
        { hostId: descriptor.hostId, cols, rows },
        handleData,
        handleExit,
        (osId, prettyName) => {
          if (!run.ended) session.callbacks.onRemoteOs(osId, prettyName);
        },
      );
      result = { sessionId: spawned.sessionId, title: spawned.title };
    } else {
      const spawned = await spawnPty(
        { cols, rows, ref: descriptor.ref },
        handleData,
        (code) => handleExit({ code }),
      );
      result = { sessionId: spawned.sessionId, title: spawned.shellName };
    }
  } catch (error) {
    if (run.ended) return null;
    run.end();
    throw error;
  }

  // The exit channel and spawn reply arrive independently. A superseded
  // launch may still have created a process that we need to close.
  if (!run.attach(result.sessionId)) {
    if (!sawExit) void killBackend(descriptor, result.sessionId).catch(() => {});
    return null;
  }
  if (term.cols !== cols || term.rows !== rows) scheduleResize(session);
  return result;
}

export const terminalManager = {
  configure(partial: Partial<ManagerConfig>): void {
    const previous = config;
    config = { ...config, ...partial };
    for (const session of sessions.values()) {
      if (partial.fontSize !== undefined && partial.fontSize !== previous.fontSize) {
        session.term.options.fontSize = partial.fontSize;
        this.fitSession(sessionIdOf(session));
      }
      if (partial.scrollback !== undefined && partial.scrollback !== previous.scrollback) {
        session.term.options.scrollback = partial.scrollback;
      }
      if (partial.theme !== undefined && partial.theme !== previous.theme) {
        session.term.options.theme = currentTheme();
      }
    }
  },

  defaultShellRef(): ShellRef | undefined {
    return config.defaultShell;
  },

  async createSession(
    sessionId: string,
    descriptor: SpawnDescriptor,
    callbacks: SessionCallbacks,
  ): Promise<ManagedSpawnResult | null> {
    const runtime = await import("./terminalRuntime").catch(() => {
      throw new Error("Luma couldn’t load the terminal renderer. Try opening the session again.");
    });
    // The user can switch tabs or close a restored pane before the first
    // renderer loads. Only the closed pane must skip its backend launch.
    if (!callbacks.isOpen()) return null;
    const { Terminal, FitAddon, SearchAddon, WebLinksAddon } = runtime;

    // Resolve the configured default shell for local sessions launched without
    // an explicit ref (the + button / Ctrl+Shift+T).
    const resolved: SpawnDescriptor =
      descriptor.kind === "local"
        ? { kind: "local", ref: descriptor.ref ?? config.defaultShell }
        : descriptor;
    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: FONT_FAMILY,
      fontSize: config.fontSize,
      scrollback: config.scrollback,
      theme: currentTheme(),
    });
    const fit = new FitAddon();
    const search = new SearchAddon({ highlightLimit });
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        void openUrl(uri);
      }),
    );

    const session: ManagedSession = {
      term,
      fit,
      search,
      run: newRun(resolved, callbacks),
      draining: false,
      descriptor: resolved,
      callbacks,
      disposed: false,
      sshTranscript: "",
      lastPromptSignature: "",
      sshStage: "starting",
      sshIssueReported: false,
      sshFinalizing: false,
      resizeTimer: null,
    };
    sessions.set(sessionId, session);

    installKeyHandlers(session);
    term.onTitleChange((title) => {
      if (!session.draining && !session.disposed && title.trim()) callbacks.onTitle(title);
    });
    term.onData((data) => {
      if (!session.draining) session.run.send(data);
    });
    term.onResize(() => scheduleResize(session));

    const pendingHost = pendingHosts.get(sessionId);
    if (pendingHost) {
      pendingHosts.delete(sessionId);
      this.attach(sessionId, pendingHost);
    }

    return spawnBackend(session);
  },

  /** Mount the terminal into a host element (tab activation). */
  attach(sessionId: string, host: HTMLElement): void {
    const session = sessions.get(sessionId);
    if (!session) {
      pendingHosts.set(sessionId, host);
      return;
    }
    pendingHosts.delete(sessionId);
    // A freshly created terminal renders on open(); an already-opened one is
    // being re-attached after a tab switch and needs an explicit repaint below.
    const existing = session.term.element;
    const reattaching = existing !== undefined;
    if (!existing) {
      session.term.open(host);
      void loadWebgl(session.term);
    } else {
      host.appendChild(existing);
    }
    // The pane's focus effect may have already run while xterm was loading.
    // Input must work even when WebKit defers the next paint.
    this.focus(sessionId);
    requestAnimationFrame(() => {
      // A later tab switch can detach or move this terminal before the frame.
      if (session.disposed || !host.isConnected || session.term.element?.parentElement !== host) return;
      this.fitSession(sessionId);
      // Re-appending a terminal element detaches and reconnects its canvases;
      // under the WebGL renderer the drawing buffer is cleared on detach, so an
      // idle session (no new output) would stay blank until it next writes.
      // fit() only refreshes when dimensions change, so force a full-viewport
      // repaint of the preserved buffer whenever we re-attach.
      if (reattaching) {
        session.term.refresh(0, session.term.rows - 1);
      }
    });
  },

  /** Unmount from the DOM without destroying the terminal (tab switch). */
  detach(sessionId: string): void {
    pendingHosts.delete(sessionId);
    const session = sessions.get(sessionId);
    session?.term.element?.remove();
  },

  fitSession(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session?.term.element?.isConnected) return;
    try {
      session.fit.fit();
    } catch {
      // Ignore fit errors during teardown.
    }
  },

  focus(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session?.term.element?.isConnected && session.callbacks.shouldFocus()) {
      session.term.focus();
    }
  },

  /** Whether the terminal currently has a text selection (drives the enabled
   * state of the right-click "Copy" action). */
  hasSelection(sessionId: string): boolean {
    return sessions.get(sessionId)?.term.hasSelection() ?? false;
  },

  /** Copy the current selection to the clipboard, mirroring the Ctrl+Shift+C
   * key handler. Terminal bytes never pass through React. */
  copySelection(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    const selection = session.term.getSelection();
    if (selection) void navigator.clipboard.writeText(selection);
    session.term.focus();
  },

  /** Paste clipboard text into the terminal, mirroring the Ctrl+Shift+V key
   * handler (bracketed-paste aware via xterm's paste path). */
  paste(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    pasteClipboard(session);
    session.term.focus();
  },

  /** Select the entire terminal buffer. */
  selectAll(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.term.selectAll();
    session.term.focus();
  },

  /** Clear the terminal viewport (keeps the current prompt line). */
  clear(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.term.clear();
    session.term.focus();
  },

  /** Insert text at the prompt (snippet "Insert"). Uses xterm's paste path so
   * bracketed-paste-aware shells receive it as a single edit, not execution. */
  insertText(sessionId: string, text: string): void {
    const session = sessions.get(sessionId);
    if (!session || session.run.ended) return;
    session.term.paste(text);
    session.term.focus();
  },

  /** Send raw input to the backend PTY (snippet "Run" appends a carriage
   * return). Mirrors the onData path so pre-spawn input is queued. */
  sendInput(sessionId: string, data: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.run.send(data);
    session.term.focus();
  },

  /** Reply to an interactive SSH CREDENTIAL prompt (password / private-key
   * passphrase) by writing it to the PTY. Host-key trust is NOT handled here —
   * it goes through the store's backend preflight before spawn. */
  answerSshPrompt(sessionId: string, value: string): void {
    const session = sessions.get(sessionId);
    if (!session || session.run.ended || session.descriptor.kind !== "ssh") return;
    session.lastPromptSignature = "";
    session.sshTranscript = "";
    session.run.send(`${value}\r`);
  },

  currentRun(sessionId: string): symbol | undefined {
    const session = sessions.get(sessionId);
    if (session && !session.draining && !session.run.ended) return session.run.token;
  },

  hasSession(sessionId: string): boolean {
    return sessions.has(sessionId);
  },

  async restart(sessionId: string): Promise<ManagedSpawnResult | null> {
    const session = sessions.get(sessionId);
    if (!session) throw new Error("unknown session");
    cancelResize(session);
    const previous = session.run.end();
    const next = newRun(session.descriptor, session.callbacks);
    session.run = next;
    const closing = previous && killBackend(session.descriptor, previous).catch(() => {});

    // reset() does not empty xterm's asynchronous parser queue. Wait behind
    // old output so its title changes and cursor replies cannot cross launches.
    session.draining = true;
    await new Promise<void>((resolve) => session.term.write("", resolve));
    if (next.ended) return null;
    session.term.reset();
    session.draining = false;
    await closing;
    if (next.ended) return null;
    return spawnBackend(session);
  },

  startSearch(sessionId: string, onResult: (result: SearchResult) => void) {
    const session = sessions.get(sessionId);
    return session && startSearch(session, onResult);
  },

  dispose(sessionId: string): void {
    pendingHosts.delete(sessionId);
    const session = sessions.get(sessionId);
    if (!session) return;
    session.disposed = true;
    cancelResize(session);
    const backendId = session.run.end();
    if (backendId) void killBackend(session.descriptor, backendId).catch(() => {});
    session.term.dispose();
    sessions.delete(sessionId);
  },
};

function sessionIdOf(target: ManagedSession): string {
  for (const [id, session] of sessions) {
    if (session === target) return id;
  }
  return "";
}
