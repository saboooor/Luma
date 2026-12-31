import { useEffect, useState, type ComponentType } from "react";

const screens = {
  settings: () => import("../features/settings/SettingsScreen").then((m) => m.SettingsScreen),
  keychain: () => import("../features/keychain/KeychainScreen").then((m) => m.KeychainScreen),
  snippets: () => import("../features/snippets/SnippetsScreen").then((m) => m.SnippetsScreen),
  sftp: () => import("../features/sftp/SftpScreen").then((m) => m.SftpScreen),
};

/** Only the requested view waits for its chunk. The workspace, global dialogs
 * and transfer queue continue running even if a view cannot load. */
export function DeferredScreen({ view }: { view: keyof typeof screens }) {
  const [Screen, setScreen] = useState<ComponentType | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void screens[view]().then(
      (loaded) => { if (active) setScreen(() => loaded); },
      () => { if (active) setScreen("failed"); },
    );
    return () => { active = false; };
  }, [view, attempt]);

  if (Screen === "failed") {
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 text-sm">
        <p>Luma couldn’t load this screen.</p>
        <button
          type="button"
          className="rounded-md bg-accent px-3 py-1.5 font-medium text-accent-foreground"
          onClick={() => {
            setScreen(null);
            setAttempt((n) => n + 1);
          }}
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
