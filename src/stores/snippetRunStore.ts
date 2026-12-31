import { create } from "zustand";
import {
  neededVariables,
  substituteVariables,
  type Snippet,
} from "../lib/snippets";
import { terminalManager } from "../features/terminal/terminalManager";
import { useSessionStore } from "./sessionStore";
import { useUiStore } from "./uiStore";
import { sameTarget, snippetTarget, type SnippetTarget } from "../features/snippets/snippetTarget";

/*
 * Coordinates snippet insertion. Both the snippets screen and the command
 * palette dispatch through here so variable prompting and terminal writes go
 * through one path — and always through terminalManager, never React state.
 */

export type SnippetMode = "insert" | "run";

export type PendingSnippet = {
  snippet: Snippet;
  mode: SnippetMode;
  variables: string[];
  target: SnippetTarget;
};

type SnippetRunState = {
  /** Set while awaiting variable values; drives the prompt dialog. */
  pending: PendingSnippet | null;
  notice: string | null;
  request: (snippet: Snippet, mode: SnippetMode) => void;
  submit: (values: Record<string, string>) => void;
  cancel: () => void;
  invalidate: (pending: PendingSnippet) => void;
};

function currentTarget(snippet: Snippet) {
  return snippetTarget(useSessionStore.getState(), snippet.hostId, terminalManager.currentRun);
}

function write(target: SnippetTarget, command: string, mode: SnippetMode) {
  const ui = useUiStore.getState();
  ui.closeNewTab();
  ui.closeTerminalSearch();
  ui.showTerminal();
  if (mode === "run") {
    terminalManager.sendInput(target.sessionId, command.replace(/\r?\n/g, "\r") + "\r");
  } else {
    terminalManager.insertText(target.sessionId, command);
  }
}

export const useSnippetRunStore = create<SnippetRunState>((set, get) => ({
  pending: null,
  notice: null,

  request: (snippet, mode) => {
    const target = currentTarget(snippet);
    if (!target) {
      set({ pending: null, notice: "Choose a connected terminal for this snippet and try again." });
      return;
    }
    const variables = neededVariables(snippet);
    if (!variables.length) {
      if (get().pending || get().notice) set({ pending: null, notice: null });
      write(target, snippet.command, mode);
      return;
    }
    set({ pending: { snippet, mode, variables, target }, notice: null });
  },

  submit: (values) => {
    const pending = get().pending;
    if (!pending) return;
    // A shortcut can change panes or restart a session while the prompt is
    // open. Recheck here even if React hasn't rendered the change yet.
    if (!sameTarget(pending.target, currentTarget(pending.snippet))) {
      get().invalidate(pending);
      return;
    }
    const command = substituteVariables(pending.snippet.command, values);
    write(pending.target, command, pending.mode);
    set({ pending: null });
  },

  invalidate: (pending) => {
    if (get().pending !== pending) return;
    set({
      pending: null,
      notice: "The target terminal changed. No text was sent. Choose the snippet again to continue.",
    });
  },
  cancel: () => set({ pending: null, notice: null }),
}));
