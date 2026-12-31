import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { useUiStore } from "../src/stores/uiStore.ts";

const ui = useUiStore.getState;
afterEach(() => useUiStore.setState(useUiStore.getInitialState(), true));

test("search brings its terminal forward from another view or the launcher", () => {
  for (const navigate of [ui().openSettings, ui().openKeychain, ui().openNewTab]) {
    navigate();
    ui().openTerminalSearch("first");
    assert.equal(ui().mainView, "terminal");
    assert.equal(ui().newTabOpen, false);
    assert.deepEqual(ui().terminalSearch, { sessionId: "first" });
  }
});

test("a repeated search command requests focus again without changing sessions", () => {
  ui().openTerminalSearch("first");
  const initial = ui().terminalSearch;
  ui().openTerminalSearch("first");
  assert.notEqual(ui().terminalSearch, initial);
  assert.equal(ui().terminalSearch?.sessionId, "first");
  ui().closeTerminalSearch();
  assert.equal(ui().terminalSearch, null);
  assert.equal(ui().mainView, "terminal");
});

test("navigation dismisses search so returning to the workspace can focus a terminal", () => {
  for (const navigate of [
    ui().openNewTab,
    ui().openSettings,
    ui().openKeychain,
    () => ui().selectSection("logs"),
    () => ui().openSection("hosts"),
  ]) {
    ui().openTerminalSearch("first");
    navigate();
    assert.equal(ui().terminalSearch, null);
  }
});
