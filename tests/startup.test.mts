import { strict as assert } from "node:assert";
import { test } from "node:test";
import { build } from "vite";

test("a cold Hosts launch does not load the terminal renderer or secondary screens", async () => {
  // Check actual production dependencies, including any transitive static
  // imports. Chunk names and byte counts vary by bundler and platform.
  const expectedDeferred = [
    "/@xterm/xterm/",
    "/@xterm/addon-search/",
    "/src/features/terminal/Workspace.tsx",
    "/src/features/terminal/SerialConnectDialog.tsx",
    "/src/features/terminal/NewTabLauncher.tsx",
    "/src/features/terminal/PaneView.tsx",
    "/src/features/hosts/HostEditorDialog.tsx",
    "/src/features/hosts/IdentitiesDialog.tsx",
    "/src/features/hosts/ImportDialog.tsx",
    "/src/features/sftp/SftpScreen.tsx",
    "/src/features/settings/SettingsScreen.tsx",
    "/src/features/keychain/KeychainScreen.tsx",
    "/src/features/snippets/SnippetsScreen.tsx",
  ];
  const found = new Set<string>();
  const startup = new Set<string>();
  await build({
    logLevel: "error",
    build: { write: false },
    plugins: [{
      name: "inspect-startup",
      generateBundle(_options, bundle) {
        const pending = Object.values(bundle)
          .filter((item) => item.type === "chunk" && item.isEntry)
          .map((item) => item.fileName);
        const initial = new Set<string>();
        while (pending.length) {
          const file = pending.pop()!;
          const item = bundle[file];
          if (initial.has(file) || item?.type !== "chunk") continue;
          initial.add(file);
          pending.push(...item.imports);
        }
        assert.ok(initial.size, "missing application entry");
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk") continue;
          for (const id of chunk.moduleIds) {
            for (const path of expectedDeferred) {
              if (!id.replaceAll("\\", "/").includes(path)) continue;
              found.add(path);
              if (initial.has(chunk.fileName)) startup.add(path);
            }
          }
        }
      },
    }],
  });
  assert.deepEqual(found, new Set(expectedDeferred), "check that all features are still built");
  assert.deepEqual([...startup], [], "features loaded before opening their first session or view");
});
