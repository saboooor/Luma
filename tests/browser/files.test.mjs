import { strict as assert } from "node:assert";
import { after, before, test } from "node:test";
import { createApp } from "./app.mjs";

let app;
before(async () => { app = await createApp(); });
after(() => app?.close());

async function openFiles(t, count = 10_020) {
  const page = await app.open(t, {
    hosts: [
      { id: "storage", name: "Test Storage", hostname: "example.invalid" },
      { id: "archive", name: "Archive", hostname: "archive.invalid" },
    ].map((host) => ({
      ...host, port: 22, username: "files", tags: [], favorite: false, groupId: null, authenticationType: "agent",
    })),
  });

  await page.evaluate((count) => {
    const tauri = window.__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    fixture.transfers = [];
    fixture.cancelled = [];
    fixture.remoteLists = 0;
    fixture.finish = (index, state = "completed") => {
      fixture.transfers[index].onProgress.onmessage({
        transferId: "transfer-" + (index + 1), state,
        total: 10, transferred: state === "completed" ? 10 : 0, errorMessage: null,
      });
    };
    tauri.invoke = async (command, args) => {
      if (command === "sftp_connect") return { sftpSessionId: "mock-" + args.hostId, initialPath: "/remote" };
      if (command === "sftp_disconnect") {
        fixture.disconnected = true;
        return;
      }
      if (command === "sftp_cancel") {
        fixture.cancelled.push(args.transferId);
        return;
      }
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
        if (remote) {
          fixture.remoteLists++;
          if (fixture.copyVisible) {
            entries.push({ ...entries[0], name: "copied.log", path: path + "/copied.log" });
          }
        }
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

async function uploadAll(t, count) {
  const { page, local } = await openFiles(t, count);
  await row(local, 0).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.getByRole("button", { name: "Upload (" + count + ")" }).click();
  await page.waitForFunction(() => fixture.transfers.length > 0);
  return page;
}

test("batch transfers wait for completion and cancelling a waiting row stays local", async (t) => {
  const page = await uploadAll(t, 9);
  assert.equal(await page.evaluate(() => fixture.transfers.length), 4);
  await page.getByRole("button", { name: /^Transfers/ }).click();
  await page.getByRole("button", { name: "Cancel transfer of file-000004.log" }).click();
  assert.deepEqual(await page.evaluate(() => fixture.cancelled), []);
  await page.getByRole("button", { name: "Clear finished" }).click();
  await page.evaluate(() => fixture.finish(1));
  await page.waitForFunction(() => fixture.transfers.length === 5);
  assert.equal(await page.evaluate(() => fixture.transfers[4].localPath), "/local/file-000005.log");
  await page.getByRole("button", { name: "Cancel transfer of file-000000.log" }).click();
  assert.deepEqual(await page.evaluate(() => fixture.cancelled), ["transfer-1"]);
  assert.equal(await page.evaluate(() => fixture.transfers.length), 5);
  await page.evaluate(() => fixture.finish(0, "cancelled"));
  await page.waitForFunction(() => fixture.transfers.length === 6);
  assert.equal(await page.evaluate(() => fixture.transfers[5].localPath), "/local/file-000006.log");
});

test("a disconnect retires waiting transfers before late completion events", async (t) => {
  const page = await uploadAll(t, 12);
  assert.equal(await page.evaluate(() => fixture.transfers.length), 4);
  await page.getByRole("button", { name: "Disconnect" }).click();
  const dialog = page.getByRole("dialog");
  assert.match(await dialog.innerText(), /Cancel 12 /);
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.waitForFunction(() => fixture.disconnected);
  await page.evaluate(() => {
    for (const index of [2, 0, 3, 1]) fixture.finish(index);
  });
  await page.getByRole("button", { name: /^Transfers/ }).click();
  await page.getByRole("button", { name: "Clear finished" }).waitFor();
  assert.equal(await page.getByText("Cancelled", { exact: true }).count(), 8);
  assert.equal(await page.evaluate(() => fixture.transfers.length), 4);
  await page.getByRole("button", { name: "Clear finished" }).click();
  await page.getByRole("button", { name: /^Transfers/ }).waitFor({ state: "hidden" });
});

test("large transfer batches have bounded pages and can stop waiting copies", async (t) => {
  const page = await uploadAll(t, 121);
  await page.getByRole("button", { name: /^Transfers/ }).click();
  const drawer = page.getByRole("list", { name: "Transfer queue" });
  await drawer.waitFor();
  assert.equal(await drawer.getByRole("listitem").count(), 50);
  await page.getByRole("button", { name: "Next transfers" }).click();
  await page.getByRole("button", { name: "Next transfers" }).click();
  assert.equal(await drawer.getByRole("listitem").count(), 21);
  await drawer.getByText("file-000120.log").waitFor();
  await page.getByRole("button", { name: /Cancel queued/ }).click();
  assert.equal(await drawer.getByText("Cancelled", { exact: true }).count(), 21);
  await page.getByRole("button", { name: "Clear finished" }).click();
  assert.equal(await drawer.getByRole("listitem").count(), 4);
  assert.equal(await page.evaluate(() => fixture.transfers.length), 4);
  assert.deepEqual(await page.evaluate(() => fixture.cancelled), []);
});

test("a burst of completions reloads the destination once with the last copy visible", async (t) => {
  const page = await uploadAll(t, 16);
  const lists = await page.evaluate(async () => {
    const before = fixture.remoteLists;
    for (let i = 0; i < 16; i++) {
      if (i === 15) fixture.copyVisible = true;
      fixture.finish(i);
      await Promise.resolve();
    }
    return before;
  });
  await page.getByLabel("Filter Test Storage files").fill("copied");
  await page.getByText("copied.log", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => fixture.remoteLists), lists + 1);
});

test("a duplicate batch is blocked while both running and waiting paths are reserved", async (t) => {
  const page = await uploadAll(t, 51);
  await page.getByRole("button", { name: "Upload (51)" }).click();
  await page.getByRole("status").filter({ hasText: "51 need attention" }).waitFor();
  await page.getByRole("button", { name: /^Transfers/ }).click();
  const filter = page.getByRole("combobox", { name: "Filter transfers" });
  await filter.selectOption("issues");
  const drawer = page.getByRole("list", { name: "Transfer queue" });
  await drawer.getByText("file-000000.log").waitFor();
  await page.getByRole("button", { name: "Next transfers" }).click();
  await drawer.getByText("file-000050.log").waitFor();
  assert.equal(await drawer.getByText(/already queued or running/).count(), 1);
  await filter.selectOption("active");
  assert.equal(await drawer.getByText("Running", { exact: true }).count(), 4);
  assert.equal(await drawer.getByText("Queued", { exact: true }).count(), 46);
  assert.equal(await page.evaluate(() => fixture.transfers.length), 4);
});

test("a rejected start releases its slot without resetting the other copies", async (t) => {
  const { page, local } = await openFiles(t, 6);
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === "sftp_upload" && args.localPath.endsWith("000001.log")) {
        throw new Error("Source no longer available");
      }
      return invoke(command, args);
    };
  });
  await row(local, 0).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.getByRole("button", { name: "Upload (6)" }).click();
  await page.getByRole("status").filter({ hasText: "1 needs attention" }).waitFor();
  await page.getByRole("button", { name: /^Transfers/ }).click();
  assert.deepEqual(await page.evaluate(() => fixture.transfers.map((f) => f.localPath)), [
    "/local/file-000000.log", "/local/file-000002.log", "/local/file-000003.log", "/local/file-000004.log",
  ]);
  await page.getByRole("button", { name: "Retry transfer of file-000001.log" }).click();
  await page.evaluate(() => fixture.finish(2));
  await page.waitForFunction(() => fixture.transfers.length === 5);
  assert.equal(await page.evaluate(() => fixture.transfers.at(-1).localPath), "/local/file-000005.log");
});

test("cancelling an archive batch leaves the other host's files in order", async (t) => {
  const page = await uploadAll(t, 7);
  await page.keyboard.press("ControlOrMeta+Shift+p");
  const palette = page.getByRole("combobox", { name: "Search commands" });
  await palette.fill("sftp files transfer archive.invalid");
  await page.getByRole("option").filter({ hasText: "Archive" }).click();
  await page.getByRole("grid", { name: "Archive files" }).waitFor();
  await row(page.getByRole("grid", { name: "Local files" }), 0).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.getByRole("button", { name: "Upload (7)" }).click();
  await page.getByRole("button", { name: /10 queued/ }).click();
  await page.getByRole("button", { name: "Cancel queued for Archive (7)" }).click();
  await page.getByRole("button", { name: /3 queued/ }).waitFor();
  await page.evaluate(() => [1, 3, 2, 0].forEach((i) => fixture.finish(i)));
  await page.waitForFunction(() => fixture.transfers.length === 7);
  assert.deepEqual(await page.evaluate(() => fixture.transfers.slice(4).map((copy) => [
    copy.sessionId, copy.localPath,
  ])), [
    ["mock-storage", "/local/file-000004.log"],
    ["mock-storage", "/local/file-000005.log"],
    ["mock-storage", "/local/file-000006.log"],
  ]);
});

test("copies made during a slow folder refresh appear after the old listing arrives", async (t) => {
  const page = await uploadAll(t, 2);
  await page.clock.install();
  const before = await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (command, args) => {
      const result = await invoke(command, args);
      if (command !== "sftp_list") return result;
      tauri.invoke = invoke;
      return new Promise((resolve) => {
        fixture.releaseListing = () => resolve(result);
      });
    };
    fixture.finish(0);
    return fixture.remoteLists;
  });
  await page.clock.fastForward(1000);
  await page.waitForFunction(() => !!fixture.releaseListing);
  await page.evaluate(() => {
    fixture.copyVisible = true;
    fixture.finish(1);
  });
  await page.clock.fastForward(1000);
  assert.equal(await page.evaluate(() => fixture.remoteLists), before + 1);
  await page.evaluate(() => fixture.releaseListing());
  await page.getByText("copied.log", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => fixture.remoteLists), before + 2);
});
