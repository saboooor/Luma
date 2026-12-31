import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createTerminalRun } from "../src/features/terminal/terminalRun.ts";

function backend() {
  const calls: [string, string][] = [];
  const waiting: { finish: () => void; fail: () => void }[] = [];
  let failures = 0;
  const start = () => createTerminalRun(
    (id, data) => new Promise<void>((resolve, reject) => {
      calls.push([id, data]);
      waiting.push({ finish: resolve, fail: () => reject(new Error("write failed")) });
    }),
    () => { failures++; },
  );
  return { start, calls, waiting, get failures() { return failures; } };
}

test("serializes queued input, keystrokes and snippets for one launch", async () => {
  const io = backend();
  const run = io.start();
  run.send("a");
  run.send("b");
  assert.equal(io.calls.length, 0);
  assert.equal(run.attach("one"), true);
  run.send("c");
  assert.deepEqual(io.calls, [["one", "a"]]);
  io.waiting.shift()!.finish();
  await settle();
  assert.deepEqual(io.calls.at(-1), ["one", "b"]);
  io.waiting.shift()!.finish();
  await settle();
  assert.deepEqual(io.calls.at(-1), ["one", "c"]);
  io.waiting.shift()!.finish();
  await settle();
  assert.equal(io.calls.length, 3);
  assert.equal(io.failures, 0);
  assert.equal(run.backendId, "one");
  assert.equal(run.attach("two"), false);
  assert.equal(run.end(), "one");
  assert.equal(run.end(), null);
  assert.equal(run.backendId, null);
});

test("an early exit cannot be undone by the spawn reply", () => {
  const io = backend();
  const run = io.start();
  run.send("before");
  run.end();
  assert.equal(run.ended, true);
  assert.equal(run.attach("late"), false);
  run.send("after");
  assert.equal(run.backendId, null);
  assert.deepEqual(io.calls, []);
});

test("a failed launch never replays its input into the next one", () => {
  const io = backend();
  const first = io.start();
  first.send("old");
  first.end();
  const retry = io.start();
  retry.send("new");
  retry.attach("retry");
  assert.deepEqual(io.calls, [["retry", "new"]]);
  io.waiting[0].finish();
});

test("closing a pane drops unsent input and ignores a late rejection", async () => {
  const io = backend();
  const first = io.start();
  first.attach("one");
  first.send("writing");
  first.send("unsent");
  first.end();
  const next = io.start();
  next.attach("two");
  next.send("fresh");
  io.waiting[0].fail();
  io.waiting[1].finish();
  await settle();
  assert.deepEqual(io.calls, [["one", "writing"], ["two", "fresh"]]);
  assert.equal(io.failures, 0);
});

test("a failed write discards queued suffixes without retrying them", async () => {
  const io = backend();
  const run = io.start();
  run.attach("one");
  run.send("prefix");
  run.send("suffix");
  run.send("\r");
  io.waiting.shift()!.fail();
  await settle();
  assert.equal(io.failures, 1);
  assert.deepEqual(io.calls, [["one", "prefix"]]);
  run.send("fresh");
  io.waiting.shift()!.finish();
  await settle();
  assert.deepEqual(io.calls.at(-1), ["one", "fresh"]);
});

test("a slow write in one pane does not block a second pane", async () => {
  const io = backend();
  const a = io.start();
  const b = io.start();
  a.attach("left");
  b.attach("right");
  a.send("a");
  b.send("b");
  b.send("c");
  io.waiting[1].finish();
  await settle();
  assert.deepEqual(io.calls, [["left", "a"], ["right", "b"], ["right", "c"]]);
  io.waiting[2].finish();
  io.waiting[0].finish();
});
