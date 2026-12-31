import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { SftpEntry } from "../src/lib/sftp.ts";
import { planTransfers } from "../src/features/sftp/transferPlan.ts";

function file(name: string, fields: Partial<SftpEntry> = {}): SftpEntry {
  return { name, path: "/from/" + name, kind: "file", size: 88, modifiedAt: 10, permissions: null, ...fields };
}

test("a mixed batch approves only listed collisions and uses the destination version", () => {
  const report = file("report");
  const entries = [file("résumé"), report, file("folder", { kind: "dir" })];
  const existing = file("report", { path: "/drop/report", size: 14, modifiedAt: 77 });
  const { files, collisions } = planTransfers(entries, { path: "/drop", entries: [existing, file("other")] }, "/");
  assert.deepEqual(collisions, ["report"]);
  assert.deepEqual(files.map((entry) => entry.replace), [null, { size: 14, modifiedAt: 77 }]);
  assert.equal(files[1].path, "/from/report");
  existing.size = 99;
  assert.equal(files[1].replace?.size, 14);
  assert.equal("replace" in report, false);
});

test("zero bytes, epoch timestamps, and missing metadata stay distinct", () => {
  for (const version of [{ size: 0, modifiedAt: 0 }, { size: null, modifiedAt: null }]) {
    const target = file("empty", version);
    const { files, collisions } = planTransfers([file("empty")], { path: ".", entries: [target] }, "/");
    assert.deepEqual(collisions, ["empty"]);
    assert.deepEqual(files[0].replace, version);
  }
});

test("a directory, link or other non-file is never presented as replaceable", () => {
  for (const kind of ["dir", "symlink", "other"] as const) {
    const entries = [file("keep", { kind })];
    assert.throws(() => planTransfers([file("other"), file("keep")], { path: "/to", entries }, "/"), /regular files/);
  }
});

test("duplicate targets and invalid destination components block the whole batch", () => {
  const target = { path: "/to", entries: [] };
  for (const name of ["", ".", "..", "a/b", "bad\0name"]) {
    assert.throws(() => planTransfers([file(name)], target, "/"), /invalid/);
  }
  assert.throws(() => planTransfers([file("a"), file("a")], target, "/"), /Duplicate/);
  for (const name of ["a\\b", "C:name"]) {
    assert.throws(() => planTransfers([file(name)], target, "\\"), /invalid/);
    assert.equal(planTransfers([file(name)], target, "/").files[0].name, name);
  }
});

test("Windows targets reject names that would be normalized or treated as devices", () => {
  const target = { path: "D:\\incoming", entries: [] };
  for (const name of [
    "trailing.", "trailing ", "song?.mp3", "two*files", "a<b", "a>b", 'a"b', "a|b", "a\x03b",
    "CoN", "prn.txt", "AUX.foo.bar", "NUL .x", "lpt1", "com2.png", "COM¹", "LPT².tar.gz",
  ]) {
    assert.throws(() => planTransfers([file("ok"), file(name)], target, "\\"), /invalid/, name);
    assert.equal(planTransfers([file(name)], { path: "/out", entries: [] }, "/").files[0].name, name);
  }
  for (const name of ["comic", "COM10", "auxiliary.txt", "lpt0.dat", " 早上好.txt", ".profile"]) {
    assert.equal(planTransfers([file(name)], target, "\\").files[0].name, name);
  }
});
