import { strict as assert } from "node:assert";
import { after, before, test } from "node:test";
import { createApp } from "./app.mjs";

let app;
before(async () => { app = await createApp(); });
after(() => app?.close());

const button = (page, name) => page.getByRole("button", { name, exact: true });
const selectedTab = (page) => page.locator('[role="tab"][aria-selected="true"]');
const terminalReady = (page) => page.waitForFunction(() =>
  document.activeElement?.classList.contains("xterm-helper-textarea"),
);

async function palette(page, search = "") {
  await page.keyboard.press("ControlOrMeta+Shift+p");
  const input = page.getByRole("combobox", { name: "Search commands" });
  await input.waitFor();
  if (search) {
    await input.fill(search);
    await page.getByRole("option").filter({ hasText: search }).first().waitFor();
  }
  return input;
}

test("a cold Hosts screen skips shell discovery and Enter on Close starts no terminal", async (t) => {
  const page = await app.open(t);
  const hosts = page.getByText("No saved hosts", { exact: true });
  await hosts.waitFor();
  const calls = await page.evaluate(() => fixture.calls);
  assert(!calls.includes("shells_detect") && !calls.includes("profiles_list"));
  const input = await palette(page);
  await input.press("Tab");
  assert(await button(page, "Close command palette").evaluate((b) => b === document.activeElement));
  await page.keyboard.press("Enter");
  await input.waitFor({ state: "hidden" });
  assert(await hosts.isVisible());
  assert.equal(await page.getByRole("tab").count(), 0);
});

test("a cold terminal accepts input before the first animation frame", async (t) => {
  const page = await app.open(t);
  await button(page, "New tab").click();
  const local = page.getByRole("button", { name: /^Local terminal/ });
  await local.evaluate((button) => {
    // A WebKit webview can suspend painting while the renderer loads.
    window.requestAnimationFrame = () => 0;
    button.click();
  });
  const input = page.locator(".xterm-helper-textarea");
  await input.waitFor({ state: "attached" });
  assert(await input.evaluate((el) => el === document.activeElement));
  await page.keyboard.type("ok");
  await page.waitForFunction(() => fixture.runs[0]?.input === "ok", null, { polling: 20 });
});

test("delayed shell results do not replace the highlighted command", async (t) => {
  const page = await app.open(t, { deferShells: true });
  const input = await palette(page);
  await page.waitForFunction(() => typeof fixture.resolveShells === "function");
  const selected = page.locator('[role="option"][aria-selected="true"]');
  await input.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true,
  })));
  await input.press("ArrowDown");
  assert.equal(await selected.innerText(), "Open serial terminal");
  await page.evaluate(() => fixture.resolveShells([{ id: "late", name: "Late shell" }]));
  await page.getByRole("option", { name: /Late shell/ }).waitFor();
  assert.equal(await selected.innerText(), "Open serial terminal");
  await input.press("Enter");
  await page.getByRole("dialog", { name: "Serial terminal" }).waitFor();
  assert.equal(await page.getByRole("tab").count(), 0);
});

test("Escape dismisses the palette before the launcher and preserves the filter", async (t) => {
  const page = await app.open(t, { tabs: 1 });
  await terminalReady(page);
  await page.keyboard.press("ControlOrMeta+Shift+t");
  const filter = page.getByLabel("Search hosts and workspace templates");
  await filter.fill("remember this");
  const input = await palette(page);
  await input.press("Escape");
  await input.waitFor({ state: "hidden" });
  assert.equal(await filter.inputValue(), "remember this");
  assert(await filter.evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Escape");
  await terminalReady(page);
});

test("retrying a missing workspace chunk keeps the original session", async (t) => {
  const page = await app.open(t, { tabs: 1, failOnce: "Workspace" });
  await page.getByRole("alert").filter({ hasText: "load this screen" }).waitFor();
  await page.waitForFunction(() => fixture.runs.length === 1);
  await button(page, "Retry").click();
  await terminalReady(page);
  await page.keyboard.type("ok");
  await page.waitForFunction(() => fixture.runs[0].input === "ok");
  assert.equal(await page.evaluate(() => fixture.runs.length), 1);
});

test("search filters live output and Escape returns input to the terminal", async (t) => {
  const page = await app.open(t, { tabs: 1 });
  await terminalReady(page);
  await page.evaluate(() => fixture.runs[0].output("alpha ALPHA alphabet\r\n"));
  await page.keyboard.press("ControlOrMeta+Shift+f");
  const search = page.getByRole("search", { name: "Terminal" });
  const status = search.getByRole("status");
  await search.getByRole("textbox").fill("alpha");
  await status.filter({ hasText: /of 3$/ }).waitFor();
  await button(page, "Whole words").click();
  await status.filter({ hasText: /of 2$/ }).waitFor();
  await button(page, "Match case").click();
  await status.filter({ hasText: "1 of 1" }).waitFor();
  await page.keyboard.press("Escape");
  await terminalReady(page);
  await page.keyboard.type("z");
  await page.waitForFunction(() => fixture.runs[0].input === "z");
});

test("the restored and keyboard-selected tabs fit in a narrow title bar", async (t) => {
  const page = await app.open(t, { tabs: 6, active: 5 });
  await terminalReady(page);
  const tabs = page.getByRole("tab");
  const visible = (index) => page.waitForFunction((index) => {
    const list = document.querySelector('[role="tablist"]');
    const item = list.querySelectorAll('[role="tab"]')[index];
    const strip = list.getBoundingClientRect();
    const tab = item.parentElement.getBoundingClientRect();
    return item.getAttribute("aria-selected") === "true"
      && tab.left >= strip.left - 1 && tab.right <= strip.right + 1;
  }, index);
  await visible(5);
  await tabs.nth(5).focus();
  await page.keyboard.press("ArrowRight");
  assert(await tabs.first().evaluate((el) => el === document.activeElement));
  assert.equal(await tabs.nth(5).getAttribute("aria-selected"), "true");
  await page.keyboard.press("Enter");
  await visible(0);
  await terminalReady(page);
  await page.keyboard.press("Control+Shift+Tab");
  await visible(5);
});

for (const mode of ["Run", "Insert", "switch", "close"]) {
  test("snippet target and focus after " + mode, async (t) => {
    const page = await app.open(t, { tabs: 2 });
    await terminalReady(page);
    const tab = selectedTab(page);
    const original = await tab.innerText();
    const action = mode === "Insert" ? "Insert" : "Run";
    const input = await palette(page, action + ": Sample");
    await input.press("Enter");
    const field = page.getByPlaceholder("Value for {{name}}");
    await field.waitFor();
    assert(await field.evaluate((el) => el === document.activeElement));
    await page.keyboard.type("fixture");
    const changed = mode === "switch" || mode === "close";
    if (changed) {
      await page.keyboard.press(mode === "switch" ? "Control+Tab" : "ControlOrMeta+Shift+w");
      await page.getByRole("dialog", { name: "Snippet cancelled" }).waitFor();
      await page.keyboard.press("Escape");
    } else {
      await page.keyboard.press("Enter");
    }
    await terminalReady(page);
    const current = await tab.innerText();
    assert.equal(current === original, !changed);
    await page.keyboard.press("z");
    await page.waitForFunction(() => fixture.runs.some((run) => run.input.endsWith("z")));
    const runs = await page.evaluate(() => fixture.runs.map(({ shellName, input }) => [shellName, input]));
    const expected = changed ? "" : "Example fixture" + (mode === "Run" ? "\r" : "");
    for (const [name, text] of runs) {
      assert.equal(text, name === current ? expected + "z" : "");
    }
  });
}

test("serial scans reject stale results and require a fresh choice after unplugging", async (t) => {
  const page = await app.open(t);
  const port = page.getByLabel("Serial port", { exact: true });
  const connect = button(page, "Connect");
  const refresh = button(page, "Refresh serial ports");
  const open = async (n) => {
    const input = await palette(page, "Open serial terminal");
    await input.press("Enter");
    await page.waitForFunction((n) => fixture.scans.length === n, n);
  };
  const scanned = (index, paths) => page.evaluate(([index, paths]) => {
    fixture.scans[index].resolve(paths.map((path) => ({ path, kind: "unknown" })));
  }, [index, paths]);

  await open(1);
  await page.keyboard.press("Escape");
  await port.waitFor({ state: "hidden" });
  await open(2);
  await scanned(1, ["A", "B"]);
  await port.selectOption("B");
  await scanned(0, ["old"]);
  await refresh.click();
  await page.waitForFunction(() => fixture.scans.length === 3);
  assert(await connect.isDisabled());
  await page.getByLabel("Custom baud rate").press("Enter");
  await page.evaluate(() => fixture.scans[2].reject({ message: "Scan failed", category: "serial" }));
  await page.getByRole("alert").waitFor();
  assert(await connect.isDisabled());
  await refresh.click();
  await page.waitForFunction(() => fixture.scans.length === 4);
  await scanned(3, ["A", "B"]);
  await page.waitForFunction(() => document.querySelector('[aria-label="Serial port"]').value === "B");
  assert(await connect.isEnabled());
  await refresh.click();
  await page.waitForFunction(() => fixture.scans.length === 5);
  await scanned(4, ["A", "C"]);
  await page.getByText(/previous port is unavailable/i).waitFor();
  assert.equal(await port.inputValue(), "");
  assert(await connect.isDisabled());
  await port.selectOption("C");
  assert(await connect.isEnabled());
  assert.equal(await page.evaluate(() => fixture.calls.includes("serial_spawn")), false);
});

test("serial setup can retry a missing dialog and keeps settings across fresh scans", async (t) => {
  const page = await app.open(t, { failOnce: "SerialConnectDialog" });
  const open = async () => (await palette(page, "Open serial terminal")).press("Enter");
  const port = page.getByLabel("Serial port", { exact: true });
  const baud = page.getByLabel("Custom baud rate");
  await open();
  await page.getByRole("alert").getByText("Luma couldn’t load this dialog.").waitFor();
  assert.equal(await page.evaluate(() => fixture.scans.length), 0);
  await button(page, "Retry").click();
  await page.waitForFunction(() => fixture.scans.length === 1);
  await page.evaluate(() => fixture.scans[0].resolve([{ path: "A" }, { path: "B" }]));
  await port.selectOption("B");
  await baud.fill("38400");
  await button(page, "Cancel").click();
  await open();
  await page.waitForFunction(() => fixture.scans.length === 2);
  assert(await button(page, "Connect").isDisabled());
  await page.evaluate(() => fixture.scans[1].resolve([{ path: "A" }, { path: "B" }]));
  await page.waitForFunction(() => document.querySelector('[aria-label="Serial port"]').value === "B");
  assert.equal(await baud.inputValue(), "38400");
  await page.keyboard.press("Escape");
  await port.waitFor({ state: "hidden" });
});

test("closing serial setup while its form loads cannot start a background scan", async (t) => {
  const page = await app.open(t);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  await page.route("**/SerialConnectDialog-*.js", async (route) => {
    await blocked;
    await route.fallback();
  });
  try {
    await (await palette(page, "Open serial terminal")).press("Enter");
    await page.getByRole("dialog", { name: "Serial terminal" }).getByText("Opening…").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    const loaded = page.waitForEvent("requestfinished", (request) => request.url().includes("/SerialConnectDialog-"));
    release();
    await loaded;
  } finally {
    release();
  }
  assert.equal(await page.evaluate(() => fixture.scans.length), 0);
  await (await palette(page, "Open serial terminal")).press("Enter");
  await page.waitForFunction(() => fixture.scans.length === 1);
});
