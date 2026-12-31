import { useDeferredComponent } from "../hooks/useDeferredComponent";

const screens = {
  terminal: () => import("../features/terminal/Workspace").then((m) => m.Workspace),
  settings: () => import("../features/settings/SettingsScreen").then((m) => m.SettingsScreen),
  keychain: () => import("../features/keychain/KeychainScreen").then((m) => m.KeychainScreen),
  snippets: () => import("../features/snippets/SnippetsScreen").then((m) => m.SnippetsScreen),
  sftp: () => import("../features/sftp/SftpScreen").then((m) => m.SftpScreen),
};

/** Only the requested view waits for its chunk. The workspace, global dialogs
 * and transfer queue continue running even if a view cannot load. */
export function DeferredScreen({ view }: { view: keyof typeof screens }) {
  const { View: Screen, retry } = useDeferredComponent(screens[view]);

  if (Screen === "failed") {
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 text-sm">
        <p>Luma couldn’t load this screen.</p>
        <button
          type="button"
          className="rounded-md bg-accent px-3 py-1.5 font-medium text-accent-foreground"
          onClick={retry}
        >
          Retry
        </button>
      </div>
    );
  }

  if (!Screen) {
    return <div role="status" className="p-5 text-sm text-muted">Opening…</div>;
  }
  return <Screen />;
}
