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
