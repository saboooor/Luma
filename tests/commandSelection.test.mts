import { strict as assert } from "node:assert";
import { test } from "node:test";
import { commandIndex, moveCommand } from "../src/features/palette/commandSelection.ts";

const commands = (...ids: string[]) => ids.map((id) => ({ id }));

test("late shells and profiles cannot move the selection to another command", () => {
  const first = commands("new", "serial", "settings");
  const initial = first[commandIndex(first, null)].id;
  const chosen = first[moveCommand("ArrowDown", 0, first.length)!].id;
  assert.equal(chosen, "serial");
  const loaded = commands("shell", "new", "profile", "serial", "settings");
  assert.equal(commandIndex(loaded, initial), 1);
  assert.equal(commandIndex(loaded, chosen), 3);
  assert.equal(commandIndex(loaded, null), 0);
});

test("removing the highlighted command leaves no command to run until a new choice", () => {
  const remaining = commands("new", "serial", "settings");
  const index = commandIndex(remaining, "split-right");
  assert.equal(index, -1);
  assert.equal(remaining[index], undefined);
  assert.equal(moveCommand("Enter", index, remaining.length), undefined);
  assert.equal(moveCommand("ArrowDown", index, remaining.length), 0);
  assert.equal(moveCommand("ArrowUp", index, remaining.length), 2);
});

test("navigating an empty result does not prevent selection of late matches", () => {
  assert.equal(commandIndex([], null), -1);
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
    assert.equal(moveCommand(key, -1, 0), undefined);
  }
  assert.equal(commandIndex(commands("profile"), null), 0);
  assert.equal(moveCommand("Home", 1, 3), 0);
  assert.equal(moveCommand("End", 1, 3), 2);
  assert.equal(moveCommand("ArrowDown", 2, 3), 2);
  assert.equal(moveCommand("ArrowUp", 0, 3), 0);
});
