import { strict as assert } from "node:assert";
import { after, before, test } from "node:test";
import { createApp } from "./app.mjs";

let app;
before(async () => { app = await createApp(); });
after(() => app?.close());

function savedHosts(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: "device-" + i,
    name: "Storage " + String(i).padStart(5, "0"),
    hostname: "server-" + i + ".invalid", port: 22, username: "files",
    tags: ["label-" + i], favorite: false, groupId: null, authenticationType: "agent",
  }));
}

const connect = (page, host) => page.getByTitle(`files@${host.hostname}:22`, { exact: true });

test("changing search cannot leave a hidden host selected for a later drag", async (t) => {
  const hosts = savedHosts(8);
  const page = await app.open(t, { hosts });
  await connect(page, hosts[0]).click({ modifiers: ["ControlOrMeta"] });
  await connect(page, hosts[1]).click({ modifiers: ["ControlOrMeta"] });
  const search = page.getByLabel("Search hosts", { exact: true });
  await search.fill("server-1");
  const moved = await connect(page, hosts[1]).evaluate((button) => {
    const dataTransfer = new DataTransfer();
    const card = button.closest("[draggable]");
    card.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer }));
    card.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer }));
    return JSON.parse(dataTransfer.getData("application/x-luma-hosts"));
  });
  assert.deepEqual(moved, [hosts[1].id]);
  await search.fill("");
  await connect(page, hosts[0]).waitFor();
  assert.equal(await page.locator('[aria-selected="true"][draggable]').count(), 0);
});

test("an ordinary multi-selection can be cleared without moving or connecting", async (t) => {
  const hosts = savedHosts(8);
  const page = await app.open(t, { hosts });
  const clear = page.getByRole("button", { name: "Clear selection (2)" });
  for (const action of ["escape", "button"]) {
    for (const host of hosts.slice(0, 2)) {
      await connect(page, host).click({ modifiers: ["ControlOrMeta"] });
    }
    await clear.waitFor();
    if (action === "escape") await page.keyboard.press("Escape");
    else await clear.click();
    await clear.waitFor({ state: "hidden" });
    assert.equal(await page.locator('[aria-selected="true"][draggable]').count(), 0);
  }
});

test("folder navigation clears the selection, including via a breadcrumb", async (t) => {
  const hosts = savedHosts(5);
  const groups = [
    { id: "outer", name: "Projects", parentId: null, sortOrder: 0 },
    { id: "inner", name: "Archives", parentId: "outer", sortOrder: 0 },
  ];
  hosts[1].groupId = "inner";
  const page = await app.open(t, { hosts, groups });
  const selected = page.locator('[aria-selected="true"][draggable]');
  const path = page.getByRole("navigation", { name: "Group path" });
  for (const target of [
    page.getByText("Projects", { exact: true }),
    page.getByText("Archives", { exact: true }),
    path.getByRole("button", { name: "Projects" }),
    path.getByRole("button", { name: "Hosts" }),
  ]) {
    await connect(page, hosts[1]).click({ modifiers: ["ControlOrMeta"] });
    assert.equal(await selected.count(), 1);
    await target.click();
    assert.equal(await selected.count(), 0);
  }
});

const focused = (page) => page.evaluate(() => document.activeElement.innerText);

test("large host lists keep the last entry and keyboard actions within reach", async (t) => {
  const hosts = savedHosts(2_500);
  const page = await app.open(t, { hosts });
  await connect(page, hosts[0]).waitFor();
  assert.ok(await page.locator('[draggable="true"][aria-selected]').count() < 80);
  await connect(page, hosts[0]).focus();
  await page.keyboard.press("End");
  assert.match(await focused(page), /Storage 02499/);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Favorite Storage 02499");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Port forwarding" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "hidden" });
  await page.waitForFunction(() =>
    document.activeElement.getAttribute("aria-label") === "Storage 02499 actions",
  );
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Home");
  assert.match(await focused(page), /Storage 00000/);
  for (const [width, columns] of [[720, 1], [980, 2], [1510, 3]]) {
    await page.setViewportSize({ width, height: 680 });
    await page.keyboard.press("ArrowDown");
    assert.match(await focused(page), new RegExp("Storage 0000" + columns));
    await page.keyboard.press("PageDown");
    assert.doesNotMatch(await focused(page), new RegExp("Storage 0000" + columns));
    await page.keyboard.press("Home");
  }
  await connect(page, hosts[1]).focus();
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Storage 00000 actions");
  await page.getByLabel("Search hosts", { exact: true }).fill("label-2499");
  await connect(page, hosts.at(-1)).waitFor();
  assert.equal(await page.locator('[draggable="true"][aria-selected]').count(), 1);
});

test("scrolling keeps a focused card and a multi-host drag source mounted", async (t) => {
  const hosts = savedHosts(1_200);
  const page = await app.open(t, { hosts });
  await connect(page, hosts[0]).click({ modifiers: ["ControlOrMeta"] });
  const list = page.getByRole("list", { name: "Saved hosts" });
  const scroll = (index) => list.evaluate((grid, index) => {
    const body = grid.closest(".overflow-y-auto");
    const top = grid.getBoundingClientRect().top - body.getBoundingClientRect().top;
    body.scrollTop += top + grid.scrollHeight * index / 1_200;
  }, index);
  await scroll(310);
  const second = connect(page, hosts[312]);
  await second.click({ modifiers: ["ControlOrMeta"] });
  await second.focus();
  await scroll(970);
  await connect(page, hosts[972]).waitFor();
  assert.match(await focused(page), /Storage 00312/);
  await connect(page, hosts[972]).click({ modifiers: ["ControlOrMeta"] });
  const drag = await page.evaluateHandle(() => new DataTransfer());
  const source = list.locator('[aria-posinset="973"] [draggable]');
  await source.dispatchEvent("dragstart", { dataTransfer: drag });
  await scroll(14);
  await connect(page, hosts[16]).waitFor();
  assert.equal(await source.count(), 1);
  assert.deepEqual(await drag.evaluate((data) => JSON.parse(data.getData("application/x-luma-hosts"))),
    [hosts[0].id, hosts[312].id, hosts[972].id]);
  await source.dispatchEvent("dragend", { dataTransfer: drag });
  await drag.dispose();
});

test("SFTP shows a connection failure even when the last host was below the fold", async (t) => {
  const hosts = savedHosts(750);
  const page = await app.open(t, { hosts });
  await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (cmd, args) => {
      if (cmd !== "sftp_connect") return invoke(cmd, args);
      fixture.attempted = args.hostId;
      throw { category: "timeout", message: "Timed out" };
    };
  });
  await page.getByLabel("Toggle SFTP section").click();
  await page.getByText(hosts.at(-1).name, { exact: true }).click();
  const error = page.getByText("The connection timed out before it could be established.");
  await error.waitFor();
  assert.equal(await page.evaluate(() => fixture.attempted), hosts.at(-1).id);
  await page.waitForFunction(() => {
    const button = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Dismiss");
    return button && button.getBoundingClientRect().top > 0;
  });
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await error.waitFor({ state: "hidden" });
});

for (const mode of ["New tab", "SFTP"]) {
  test(mode + " searches all saved hosts even when the recent list is short", async (t) => {
    const hosts = savedHosts(2_500);
    const recent = [hosts[100], hosts[12]];
    const page = await app.open(t, { hosts, recent });
    const sftp = mode === "SFTP";
    await page.getByRole("button", { name: sftp ? "Toggle SFTP section" : mode, exact: true }).click();
    const list = page.getByRole("list", { name: sftp ? "SFTP hosts" : "Recent connections" });
    const first = list.locator("li").first().getByRole("button");
    await first.waitFor();
    assert.match(await first.innerText(), /Storage 00100/);
    assert.ok(await list.getByRole("button").count() < 80);
    const search = page.getByLabel(sftp ? "Search SFTP hosts" : "Search hosts and workspace templates");
    await search.fill("  files ");
    const results = page.getByRole("list", { name: sftp ? "SFTP hosts" : "Search results" });
    await results.locator('[aria-setsize="2500"]').first().waitFor();
    assert.ok(await results.getByRole("button").count() < 80);
    await results.getByRole("button").first().focus();
    await page.keyboard.press("End");
    assert.match(await focused(page), /Storage 02499/);
    await search.fill("LABEL-1324");
    await page.getByText("Storage 01324", { exact: true }).waitFor();
    assert.equal(await results.getByRole("button").count(), 1);
    await search.fill("Unknown storage");
    await page.getByText(/No (matching hosts|hosts match)/).waitFor();
    await search.clear();
    await first.waitFor();
    assert.match(await first.innerText(), /Storage 00100/);
  });
}

test("pickers opened with cached hosts can scroll directly to the middle of the list", async (t) => {
  const page = await app.open(t, { hosts: savedHosts(1_200) });
  await page.getByRole("list", { name: "Saved hosts" }).waitFor();
  for (const [button, label] of [["Toggle SFTP section", "SFTP hosts"], ["New tab", "Recent connections"]]) {
    await page.getByRole("button", { name: button, exact: true }).click();
    const list = page.getByRole("list", { name: label });
    const height = await list.evaluate((grid) => {
      const body = grid.closest(".overflow-y-auto");
      const top = grid.getBoundingClientRect().top - body.getBoundingClientRect().top;
      body.scrollTop += top + grid.scrollHeight / 2;
      return grid.scrollHeight;
    });
    assert.ok(height > 20_000, label + " list was only " + height + "px tall");
    await list.getByText("Storage 00600", { exact: true }).waitFor();
    assert.ok(await list.getByRole("button").count() < 80);
  }
});

test("large folders show nested counts and cannot be moved into their own descendants", async (t) => {
  const groups = Array.from({ length: 500 }, (_, i) => ({
    id: "group-" + i, name: "Team " + i, parentId: null, sortOrder: i,
  }));
  groups.push(
    { id: "child", name: "Branch", parentId: "group-499", sortOrder: 0 },
    { id: "leaf", name: "Leaf", parentId: "child", sortOrder: 0 },
  );
  const hosts = savedHosts(142);
  hosts[1].groupId = "leaf";
  hosts[2].groupId = "group-499";
  const page = await app.open(t, { groups, hosts });
  const last = page.getByRole("button", { name: "Team 499 2 hosts · 1 folder", exact: true });
  await last.waitFor();
  await last.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const parent = page.getByRole("combobox", { name: "Parent group" });
  await parent.waitFor();
  const excluded = await parent.locator("option").evaluateAll((options) =>
    options.map((o) => o.value).filter((id) => ["group-499", "child", "leaf"].includes(id)),
  );
  assert.deepEqual(excluded, []);
  assert.ok(await page.locator('button[aria-label$="folder actions"]').count() < 75);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByText("Team 0", { exact: true }).click();
  await page.getByText(/This folder is empty/).waitFor();
  await page.getByRole("navigation", { name: "Group path" }).getByRole("button", { name: "Hosts" }).click();
  await page.getByRole("button", { name: "Team 0 0 hosts", exact: true }).focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Branch 1 host · 1 folder", exact: true }).waitFor();
  await connect(page, hosts[1]).waitFor();
  await connect(page, hosts[2]).waitFor();
  assert.equal(await page.locator("[draggable=true][aria-selected]").count(), 2);
});

test("the launcher lists large template collections and counts only direct connections", async (t) => {
  const groups = Array.from({ length: 1_001 }, (_, i) => ({
    id: "group-" + i, name: "Team " + i, parentId: i === 1 ? "group-0" : null, sortOrder: i,
  }));
  const hosts = savedHosts(1_200);
  hosts[0].groupId = "group-0";
  hosts[1].groupId = "group-1";
  hosts[2].groupId = "group-1000";
  hosts[3].groupId = "group-1000";
  const page = await app.open(t, { groups, hosts });
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  const first = page.getByRole("button", { name: "Team 0 1 connection", exact: true });
  await first.waitFor();
  assert.ok(await page.getByRole("button", { name: /connections?$/ }).count() < 70);
  await first.focus();
  await page.keyboard.press("End");
  assert.match(await focused(page), /Team 1000\s*2 connections/);
  await page.keyboard.press("ArrowUp");
  assert.match(await focused(page), /Team 999\s*0 connections/);
  await page.keyboard.press("Enter");
  assert.equal(await page.getByRole("tab").count(), 0);
  await page.getByLabel("Search hosts and workspace templates").fill("Team 1000");
  await page.getByRole("button", { name: "Team 1000 2 connections", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /connections?$/ }).count(), 1);
});

test("a large palette keeps selection attached to the right host and operation", async (t) => {
  const hosts = savedHosts(2_500);
  hosts[100].hostname = "server".repeat(35) + ".invalid";
  const page = await app.open(t, { hosts });
  await page.evaluate(() => {
    const tauri = window.__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (cmd, args) => {
      if (cmd !== "sftp_connect") return invoke(cmd, args);
      fixture.attempted = args.hostId;
      throw { category: "timeout", message: "Timed out" };
    };
  });
  await page.keyboard.press("ControlOrMeta+Shift+p");
  const input = page.getByRole("combobox", { name: "Search commands" });
  const list = page.getByRole("listbox", { name: "Commands" });
  const options = list.getByRole("option");
  await options.first().waitFor();
  assert.ok(await options.count() < 70);
  const current = list.locator('[aria-selected="true"]');
  await input.press("End");
  await current.getByText("Check for updates").waitFor();
  assert.equal(await current.getAttribute("id"), await input.getAttribute("aria-activedescendant"));
  await input.fill("sftp files transfer");
  await list.locator('[aria-setsize="2500"]').first().waitFor();
  await input.press("End");
  assert.match(await current.innerText(), /Storage 02499/);
  await input.press("PageUp");
  assert.doesNotMatch(await current.innerText(), /Storage 02499/);
  await input.press("Home");
  await current.getByText("Storage 00000").waitFor();
  await list.evaluate((el) => { el.scrollTop = el.scrollHeight * 0.6; });
  await list.getByText("Storage 01500", { exact: true }).waitFor();
  assert.equal(await current.getAttribute("id"), await input.getAttribute("aria-activedescendant"));
  assert.ok(await options.count() < 70);
  await input.fill("server".repeat(10));
  await list.getByText("Storage 00100", { exact: true }).first().waitFor();
  assert(await list.evaluate((el) => el.scrollWidth === el.clientWidth));
  assert(await list.getByText("Storage 00100", { exact: true }).first().evaluate((el) => el.clientWidth > 50));
  await input.fill("label-2499");
  assert.equal(await options.count(), 2);
  assert.match(await current.getAttribute("aria-label"), /Connect to host/);
  await input.press("ArrowDown");
  assert.match(await current.getAttribute("aria-label"), /Open SFTP/);
  await input.press("Enter");
  await page.waitForFunction(() => fixture.attempted);
  assert.equal(await page.evaluate(() => fixture.attempted), hosts.at(-1).id);
});
