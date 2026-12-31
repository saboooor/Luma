import { strict as assert } from "node:assert";
import { chromium } from "playwright-core";
import { build } from "vite";

const origin = "https://luma.invalid";

/** Build once, serve from memory, and isolate each test in a new browser context. */
export async function createApp() {
  const { output } = await build({ logLevel: "error", build: { write: false } });
  const assets = new Map(output.map((file) => ["/" + file.fileName, file]));
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
  });

  async function open(t, { tabs = 0, active = 0, deferShells = false, hosts = [], groups = [], recent = [], failOnce = null } = {}) {
    const page = await browser.newPage({
      viewport: { width: 720, height: 640 },
      serviceWorkers: "block",
    });
    const errors = [];
    page.setDefaultTimeout(5000);
    page.on("pageerror", (err) => errors.push(err.message));
    t.after(async () => {
      const unexpected = await page.evaluate(() => window.fixture?.unexpected).finally(() => page.close());
      assert.deepEqual(errors, []);
      assert.deepEqual(unexpected, []);
    });
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const file = assets.get(url.pathname === "/" ? "/index.html" : url.pathname);
      if (url.origin !== origin || !file) return route.abort();
      if (failOnce && file.type === "chunk" && file.name === failOnce) {
        failOnce = null;
        return route.abort();
      }
      if (file.type === "chunk") return route.fulfill({ contentType: "text/javascript", body: file.code });
      const type = { html: "text/html", css: "text/css", svg: "image/svg+xml" }[file.fileName.split(".").pop()];
      return route.fulfill({ contentType: type, body: Buffer.from(file.source) });
    });
    await page.addInitScript(mockBackend, { tabs, active, deferShells, hosts, groups, recent });
    await page.goto(origin);
    await page.locator("main").waitFor();
    return page;
  }

  return { open, close: () => browser.close() };
}

// Injected before the entry point. All input ends at the fixture, even if a
// regression requests a session. No Tauri runtime, system shell or device.
function mockBackend({ tabs, active, deferShells, hosts, groups = [], recent = [] }) {
  let id = 0;
  const runs = [];
  const scans = [];
  const calls = [];
  const unexpected = [];
  const settings = { "updates.checkOnLaunch": false, "workspace.restoreSessions": tabs > 0 };
  if (tabs) {
    settings["workspace.snapshot"] = {
      version: 1, activeTabIndex: active,
      tabs: Array.from({ length: tabs }, () => ({ root: { kind: "leaf", restore: { kind: "local" } } })),
    };
  }
  window.fixture = { calls, runs, scans, unexpected };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: () => ++id,
    unregisterCallback() {},
    async invoke(command, args) {
      calls.push(command);
      switch (command) {
        case "plugin:event|listen": return ++id;
        case "plugin:app|version": return "0.0.0";
        case "plugin:os|platform": return "linux";
        case "plugin:window|is_fullscreen":
        case "plugin:window|is_maximized": return false;
        case "plugin:event|unlisten":
        case "settings_set":
        case "settings_delete":
        case "pty_resize":
        case "pty_kill": return;
        case "settings_get_all": return settings;
        case "vault_status": return { configured: false, unlocked: false, remembered: false };
        case "sync_get_config": return { enabled: false, provider: null };
        case "sync_status": return {};
        case "ssh_detect": return { available: true, version: "fixture", path: null };
        case "shells_detect":
          if (!deferShells) return [];
          return new Promise((resolve) => { window.fixture.resolveShells = resolve; });
        case "hosts_list": return hosts;
        case "recent_hosts_list": return recent;
        case "host_groups_list": return groups;
        case "snippets_list":
          return [{
            id: "sample", name: "Sample", command: "Example {{name}}",
            variables: ["name"], tags: [], hostId: null, description: null,
          }];
        case "serial_ports_list":
          return new Promise((resolve, reject) => scans.push({ resolve, reject }));
        case "pty_spawn": {
          const sessionId = String(++id);
          const shellName = "Fixture " + sessionId;
          runs.push({ sessionId, shellName, input: "", output: (text) => args.onData.onmessage(text) });
          return { sessionId, shellName };
        }
        case "pty_write":
          runs.find((run) => run.sessionId === args.sessionId).input += args.data;
          return;
        default:
          if (command.endsWith("_list") || command === "tunnels_active") return [];
          unexpected.push(command);
          throw new Error("Unexpected backend call " + command);
      }
    },
  };
}
