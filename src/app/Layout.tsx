import { useEffect } from "react";
import { DeferredScreen } from "./DeferredScreen";
import { Sidebar } from "../components/Sidebar";
import { terminalManager } from "../features/terminal/terminalManager";
import { useUiStore } from "../stores/uiStore";
import { useSessionStore } from "../stores/sessionStore";
import { useTunnelStore } from "../stores/tunnelStore";
import { useSettings } from "../hooks/useSettings";
import { useTheme } from "../hooks/useTheme";
import { parseShellRef } from "../lib/terminal";
import { getAllSettings } from "../lib/settings";
import { parseSnapshot } from "../features/terminal/sessionSnapshot";
import { startSnapshotPersistence } from "../features/terminal/snapshotPersistence";
import { SETTING_KEYS } from "../types";
import { TitleBar } from "../components/TitleBar";
import { HostsScreen } from "../features/hosts/HostsScreen";
import { SectionScreen } from "../features/workspace/SectionScreen";
import { SnippetRunner } from "../features/snippets/SnippetRunner";
import { CommandPalette } from "../features/palette/CommandPalette";
import { deferredDialog } from "../components/deferredDialog";
import { SyncDialogs } from "../features/sync/SyncDialogs";
import { UpdateBanner } from "../features/updater/UpdateBanner";
import { useUpdaterStore } from "../stores/updaterStore";
import { hasPlatformModifier } from "../lib/platform";

// Keep the chosen port and line settings across opens without loading or
// scanning for serial devices when the app starts.
const SerialConnectDialog = deferredDialog(
  () => import("../features/terminal/SerialConnectDialog").then((m) => m.SerialConnectDialog),
  { title: "Serial terminal", keepMounted: true },
);

export function Layout() {
  // Applies the persisted theme to <html> and tracks system changes.
  useTheme();
  const mainView = useUiStore((s) => s.mainView);
  const hasTabs = useSessionStore((s) => s.tabs.length > 0);
  const navOpen = useUiStore((s) => s.navOpen);
  const serialOpen = useUiStore((s) => s.serialConnectOpen);
  const closeSerial = useUiStore((s) => s.closeSerialConnect);
  const { data: settings } = useSettings();

  // Push persisted terminal settings into the manager (outside React state).
  useEffect(() => {
    if (!settings) return;
    terminalManager.configure({
      fontSize: Number(settings[SETTING_KEYS.fontSize] ?? 14),
      scrollback: Number(settings[SETTING_KEYS.scrollback] ?? 5000),
      defaultShell: parseShellRef(settings[SETTING_KEYS.defaultShell]),
    });
  }, [settings]);

  // Reflect any tunnels the backend already has running (e.g. after a reload).
  useEffect(() => {
    void useTunnelStore.getState().hydrate();
  }, []);

  // Automatic, opt-out update check on launch. Runs one silent check after a
  // short delay when enabled; the store guards against nagging twice per launch
  // and swallows dev-build check failures. Kept separate from session-restore.
  useEffect(() => {
    if (!settings) return;
    if (settings[SETTING_KEYS.checkOnLaunch] === false) return; // default on
    if (useUpdaterStore.getState().autoChecked) return;
    const timer = setTimeout(() => {
      void useUpdaterStore.getState().autoCheck();
    }, 4000);
    return () => clearTimeout(timer);
  }, [settings]);

  // Restore the previous workspace (if enabled) then keep the snapshot fresh.
  // Order matters: the saved snapshot is read into memory BEFORE persistence
  // starts, so an empty-store write can never clobber it mid-restore. Each pane
  // re-spawns from its descriptor; terminal content is never restored.
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void (async () => {
      let loaded = false;
      try {
        const settings = await getAllSettings();
        const restoreEnabled =
          settings[SETTING_KEYS.restoreSessions] !== false; // default on
        const saved = settings[SETTING_KEYS.workspaceSnapshot];
        const snapshot = parseSnapshot(saved);
        const alreadyOpen = useSessionStore.getState().tabs.length > 0;
        if (
          !cancelled &&
          !alreadyOpen &&
          restoreEnabled &&
          snapshot &&
          snapshot.tabs.length > 0
        ) {
          useSessionStore.getState().restoreFromSnapshot(snapshot);
        }
        // Preserve unreadable or newer-version data until the workspace changes.
        loaded = saved == null || snapshot !== null;
      } catch {
        // First run or unreadable snapshot: start clean, surface nothing.
      } finally {
        if (!cancelled) stop = startSnapshotPersistence(loaded);
      }
    })();
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  // Global keyboard shortcuts. Terminal chords are swallowed by the xterm key
  // handler (see terminalManager) so they reach this window listener cleanly.
  useEffect(() => {
    const cycleTab = (direction: 1 | -1) => {
      const { tabs, activeTabId, setActiveTab } = useSessionStore.getState();
      if (tabs.length < 2) return;
      const current = tabs.findIndex((tab) => tab.id === activeTabId);
      const base = current === -1 ? 0 : current;
      const next = (base + direction + tabs.length) % tabs.length;
      setActiveTab(tabs[next].id);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const mod = hasPlatformModifier(event);

      // Workspace tab switching (cross-platform). Ctrl+Tab / Ctrl+Shift+Tab is
      // the universal tab-cycle chord (Ctrl even on macOS); mod+PageUp/PageDown
      // mirrors browser tab navigation. These bubble up from xterm because the
      // terminal key handler declines them.
      if (event.ctrlKey && event.code === "Tab") {
        event.preventDefault();
        cycleTab(event.shiftKey ? -1 : 1);
        return;
      }
      if (mod && (event.code === "PageUp" || event.code === "PageDown")) {
        event.preventDefault();
        cycleTab(event.code === "PageUp" ? -1 : 1);
        return;
      }

      if (!mod || !event.shiftKey) return;
      const session = useSessionStore.getState();
      switch (event.code) {
        case "KeyT":
          event.preventDefault();
          useUiStore.getState().openNewTab();
          break;
        case "KeyD":
          event.preventDefault();
          void session.splitActivePane("row");
          break;
        case "KeyE":
          event.preventDefault();
          void session.splitActivePane("column");
          break;
        case "KeyW":
          // Always consume the chord (closeActivePane no-ops when there is no
          // active session). Ctrl/Cmd+Shift+W is a reserved "close" browser
          // accelerator in the webview; preventing default here stops the webview
          // from swallowing/acting on it before the app closes the pane.
          event.preventDefault();
          session.closeActivePane();
          break;
        case "KeyP":
          event.preventDefault();
          useUiStore.getState().togglePalette();
          break;
        default:
          break;
      }
    };
    // Capture phase so the app intercepts reserved chords (notably
    // Ctrl/Cmd+Shift+W) before the webview's default browser-accelerator
    // handling, regardless of which element currently holds focus.
    window.addEventListener("keydown", onKeyDown, true);

    // Listen even while the launcher is loading. A dialog above it gets
    // Escape first so closing the palette preserves a partially typed query.
    const dismissLauncher = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const ui = useUiStore.getState();
      if (ui.mainView !== "terminal" || !ui.newTabOpen || ui.paletteOpen || ui.serialConnectOpen) return;
      event.preventDefault();
      ui.closeNewTab();
    };
    window.addEventListener("keydown", dismissLauncher);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keydown", dismissLauncher);
    };
  }, []);

  return (
    <div className="flex h-full flex-col">
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        {navOpen && <Sidebar />}
        <main
          id="main-content"
          tabIndex={-1}
          className="flex min-w-0 flex-1 flex-col bg-background"
        >
        <div className="relative min-h-0 flex-1">
          {/* An empty hidden workspace would mount the shell picker on Hosts.
              Once a tab exists, keep its terminal attached under other views. */}
          {(hasTabs || mainView === "terminal") && (
            <div className={mainView !== "terminal" ? "hidden" : "h-full"}>
              <DeferredScreen view="terminal" />
            </div>
          )}
          {mainView === "hosts" && <HostsScreen />}
          {mainView === "logs" && <SectionScreen section="logs" />}
          {mainView !== "terminal" && mainView !== "hosts" && mainView !== "logs" && (
            <DeferredScreen key={mainView} view={mainView} />
          )}
        </div>
        </main>
      </div>
      <CommandPalette />
      <SerialConnectDialog open={serialOpen} onOpenChange={(open) => !open && closeSerial()} />
      <SnippetRunner />
      <SyncDialogs />
      <UpdateBanner />
    </div>
  );
}
