import { strict as assert } from "node:assert";
import { after, before, test } from "node:test";
import { createApp } from "./app.mjs";

let app;
before(async () => { app = await createApp(); });
after(() => app?.close());

async function openFiles(t, count = 10_020) {
  const page = await app.open(t, {
    hosts: [{
      id: "storage", name: "Test Storage", hostname: "example.invalid", port: 22,
      username: "files", tags: [], favorite: false, groupId: null, authenticationType: "agent",
    }],
  });

  await page.evaluate((count) => {
    const tauri = window.__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    fixture.transfers = [];
    tauri.invoke = async (command, args) => {
      if (command === "sftp_connect") return { sftpSessionId: "mock", initialPath: "/remote" };
      if (command === "sftp_list" || command === "local_list") {
        const path = args.path ?? "/local";
        const remote = command === "sftp_list";
        const entries = Array.from({ length: count }, (_, i) => {
          const name = (remote ? "peer-" : "file-") + String(i).padStart(6, "0") + ".log";
          return {
            name, path: path + "/" + name, kind: "file", size: i + 10,
            modifiedAt: i % 2 ? 1_700_000_000 : null, permissions: remote ? "rw-r--r--" : null,
          };
        });
        return { path, entries };
      }
      if (command === "sftp_upload" || command === "sftp_download") {
        fixture.transfers.push(args);
        return { transferId: "transfer-" + fixture.transfers.length };
      }
      return invoke(command, args);
    };
  }, count);
  await page.getByLabel("Toggle SFTP section").click();
  await page.getByRole("button", { name: /Test Storage/ }).click();
  const local = page.getByRole("grid", { name: "Local files" });
  const remote = page.getByRole("grid", { name: "Test Storage files" });
  await local.waitFor();
  await remote.waitFor();
  return { page, local, remote };
}

const row = (grid, index) => grid.locator('[data-index="' + index + '"]');
const focused = (page) => page.evaluate(() => document.activeElement.dataset.index);

test("large directories keep the final file reachable and both grids small", async (t) => {
  const { page, local, remote } = await openFiles(t);
  await row(local, 0).focus();
  await page.keyboard.press("End");
  assert.equal(await focused(page), "10019");
  const last = row(local, 10_019);
  assert.equal(await last.getAttribute("aria-rowindex"), "10020");
  assert.equal(await local.getAttribute("aria-rowcount"), "10020");
  assert(await last.evaluate((el) => {
    const view = el.parentElement.parentElement.getBoundingClientRect();
    return el.getBoundingClientRect().bottom <= view.bottom + 1;
  }));
  await page.keyboard.press("Shift+ArrowUp");
  await page.getByRole("button", { name: "Upload (2)" }).waitFor();
  await page.keyboard.press("ControlOrMeta+a");
  await page.getByText("10020 selected", { exact: true }).waitFor();
  await page.keyboard.press("Home");
  assert.equal(await focused(page), "0");
  for (const grid of [local, remote]) {
    assert(await grid.getByRole("row").count() < 80);
  }
});

test("scrolling preserves selection, filtering removes it and upload uses only the remaining path", async (t) => {
  const { page, local } = await openFiles(t);
  await row(local, 1).click();
  await local.evaluate((grid) => { grid.parentElement.scrollTop = grid.scrollHeight; });
  const last = row(local, 10_019);
  await last.waitFor();
  assert.equal(await row(local, 1).getAttribute("aria-selected"), "true");
  await last.click({ modifiers: ["ControlOrMeta"] });
  await page.getByRole("button", { name: "Upload (2)" }).waitFor();
  const filter = page.getByLabel("Filter Local files");
  await filter.fill("010019");
  await page.getByRole("button", { name: "Upload (1)" }).waitFor();
  await filter.clear();
  await page.getByRole("button", { name: "Upload (1)" }).click();
  await page.waitForFunction(() => fixture.transfers.length > 0);
  assert.deepEqual(await page.evaluate(() => fixture.transfers.map((item) => item.localPath)),
    ["/local/file-010019.log"]);
});

test("the keyboard menu acts on a remote file beyond the initial viewport", async (t) => {
  const { page, remote } = await openFiles(t);
  await row(remote, 0).focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")),
    "peer-010019.log actions");
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const dialog = page.getByRole("dialog");
  assert.equal(await dialog.getByRole("textbox").inputValue(), "peer-010019.log");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement.dataset.index === "10019");
  assert.equal(await page.evaluate(() => fixture.transfers.length), 0);
});

test("resizing a pane leaves room for names and keeps Page Down in view", async (t) => {
  const { page, remote } = await openFiles(t, 2_000);
  for (const width of [720, 810, 1200, 1680]) {
    await page.setViewportSize({ width, height: 580 });
    const first = row(remote, 0);
    await first.focus();
    const available = await first.evaluate((element) =>
      element.querySelector('[role="gridcell"]').getBoundingClientRect().width);
    assert(available > 100, `file name cell is only ${available}px at ${width}px`);
    await page.keyboard.press("PageDown");
    const index = Number(await focused(page));
    assert(index > 1 && index < 20);
    await page.keyboard.press("PageUp");
    assert.equal(await focused(page), "0");
  }
});

test("dragging an entry after a long scroll includes the offscreen selection", async (t) => {
  const { page, local, remote } = await openFiles(t);
  await row(remote, 2).click();
  await remote.evaluate((grid) => { grid.parentElement.scrollTop = grid.scrollHeight; });
  const last = row(remote, 10_019);
  await last.click({ modifiers: ["ControlOrMeta"] });
  await page.getByRole("button", { name: "Download (2)" }).waitFor();
  await last.dragTo(row(local, 1));
  await page.waitForFunction(() => fixture.transfers.length === 2);
  const copied = await page.evaluate(() => fixture.transfers.map((file) => [
    file.remotePath, file.localPath, file.replace,
  ]));
  assert.deepEqual(copied, [
    ["/remote/peer-000002.log", "/local/peer-000002.log", null],
    ["/remote/peer-010019.log", "/local/peer-010019.log", null],
  ]);
});
