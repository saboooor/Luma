import { useEffect } from "react";
import { terminalManager } from "./terminalManager";
import { useSessionStore } from "../../stores/sessionStore";
import { useSnippetRunStore } from "../../stores/snippetRunStore";
import { useUiStore } from "../../stores/uiStore";
import { EmptyState } from "./EmptyState";
import { PaneTreeView } from "./PaneTreeView";
import { SearchBar } from "./SearchBar";
import { NewTabLauncher } from "./NewTabLauncher";

export function Workspace() {
  const sessions = useSessionStore((s) => s.sessions);
  const tabs = useSessionStore((s) => s.tabs);
  const activeTabId = useSessionStore((s) => s.activeTabId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const search = useUiStore((s) => s.terminalSearch);
  const newTabOpen = useUiStore((s) => s.newTabOpen);
  const dialogOpen = useUiStore((s) => s.paletteOpen || s.serialConnectOpen);
  const snippetOpen = useSnippetRunStore((s) => !!s.pending || !!s.notice);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const visible = useUiStore((s) => s.mainView === "terminal");

  // These dialogs have no trigger button to restore focus to. Wait until the
  // last one closes, including when the palette opens a snippet prompt.
  const foreground = visible && !dialogOpen && !snippetOpen;
  const canFocus = foreground && !newTabOpen;
  useEffect(() => {
    // Splitting a pane, opening a session, and closing a tab can all move
    // focus without going through the tab switcher.
    const ui = useUiStore.getState();
    if (ui.terminalSearch && ui.terminalSearch.sessionId !== activeSessionId) {
      ui.closeTerminalSearch();
    }
    if (canFocus && activeSessionId) terminalManager.focus(activeSessionId);
  }, [canFocus, activeSessionId]);

  return (
    <div className="relative h-full min-w-0">
      <div
        id="terminal-workspace"
        role={activeTab ? "tabpanel" : undefined}
        aria-labelledby={activeTab ? `terminal-tab-${activeTab.id}` : undefined}
        className={newTabOpen ? "hidden" : "h-full"}
      >
      {activeTab ? (
        <>
          {search && search.sessionId === activeSessionId && (
            <SearchBar key={search.sessionId} request={search} />
          )}
          {/* Keying by tab id detaches the previous tab's terminals and attaches
              this tab's on switch, exactly matching the single-terminal flow. */}
          <PaneTreeView key={activeTab.id} tab={activeTab} sessions={sessions} />
        </>
      ) : (
        <EmptyState />
      )}
      </div>
      {newTabOpen && <NewTabLauncher active={foreground} />}
    </div>
  );
}
