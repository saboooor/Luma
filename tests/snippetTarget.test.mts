import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { TerminalSession } from "../src/types/index.ts";
import {
  acceptsSnippet,
  sameTarget,
  selectSnippetSession,
  snippetTarget,
} from "../src/features/snippets/snippetTarget.ts";
import { createTerminalRun } from "../src/features/terminal/terminalRun.ts";
import { extractVariables, neededVariables, substituteVariables } from "../src/lib/snippets.ts";

const first: TerminalSession = {
  id: "first", activePaneId: "pane-one", title: "One", status: "connected", type: "local",
};
const second: TerminalSession = {
  id: "second", activePaneId: "pane-two", title: "Two", status: "connected", type: "ssh", hostId: "alpha",
};
const workspace = { sessions: [first, second], activeSessionId: first.id };

test("only the active connected terminal can accept snippets", () => {
  assert.equal(selectSnippetSession(workspace), first);
  for (const activeSessionId of [null, "missing"]) {
    assert.equal(selectSnippetSession({ ...workspace, activeSessionId }), undefined);
  }
  for (const status of ["connecting", "disconnected", "error"] as const) {
    const sessions = [{ ...first, status }, second];
    assert.equal(selectSnippetSession({ ...workspace, sessions }), undefined);
  }
  for (const connectionPrompt of [
    { type: "host-key" as const, keys: [] },
    { type: "credential" as const, label: "Password" },
  ]) {
    const sessions = [{ ...second, connectionPrompt }];
    assert.equal(selectSnippetSession({ sessions, activeSessionId: second.id }), undefined);
  }
});

test("a saved host restricts both Run and Insert to that SSH connection", () => {
  assert.equal(acceptsSnippet(undefined, null), false);
  assert.equal(acceptsSnippet(first, null), true);
  assert.equal(acceptsSnippet(second, null), true);
  assert.equal(acceptsSnippet(second, "alpha"), true);
  assert.equal(acceptsSnippet(second, "beta"), false);
  assert.equal(acceptsSnippet(first, "alpha"), false);
  const serial = { ...first, type: "serial" as const };
  assert.equal(acceptsSnippet(serial, null), true);
  assert.equal(acceptsSnippet(serial, "alpha"), false);
  assert.equal(snippetTarget(workspace, "alpha", () => assert.fail("wrong host")), undefined);
});

test("a pending variable prompt follows its original launch, even if a pane ID is reused", () => {
  const start = () => createTerminalRun(async () => {}, () => assert.fail("unexpected write"));
  const original = start();
  const current = () => original.ended ? undefined : original.token;
  const requested = snippetTarget(workspace, null, current)!;
  assert.equal(requested.title, first.title);
  const renamed = { ...workspace, sessions: [{ ...first, title: "New title" }] };
  assert.equal(sameTarget(requested, snippetTarget(renamed, null, current)), true);
  const switched = { ...workspace, activeSessionId: second.id };
  assert.equal(sameTarget(requested, snippetTarget(switched, null, current)), false);
  const closed = { ...workspace, sessions: [second] };
  assert.equal(sameTarget(requested, snippetTarget(closed, null, current)), false);
  original.end();
  assert.equal(sameTarget(requested, snippetTarget(workspace, null, current)), false);
  const replacement = start();
  assert.equal(sameTarget(requested, snippetTarget(workspace, null, () => replacement.token)), false);
});

test("variable substitution uses only supplied values and inserts them literally", () => {
  const command = "{{name}} {{ constructor }} {{toString}} {{__proto__}} {{ name }}";
  assert.deepEqual(extractVariables(command), ["name", "constructor", "toString", "__proto__"]);
  assert.deepEqual(neededVariables({ command, variables: ["tag", "constructor", "tag"] }),
    ["tag", "constructor", "name", "toString", "__proto__"]);
  assert.equal(substituteVariables(command, { name: "$&" }), "$&    $&");
  assert.equal(substituteVariables(command, {
    name: "X", constructor: "Y", toString: "Z", ["__proto__"]: "W",
  }), "X Y Z W X");
});
