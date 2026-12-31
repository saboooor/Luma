import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { TransferState } from "../src/lib/sftp.ts";
import {
  cancellationDue,
  queuedTransfer,
  retryBlocked,
  updateTransfer,
  type TransferEvent,
  type TransferRecord,
} from "../src/features/sftp/transferState.ts";

const session = { hostId: "alpha", sftpSessionId: "s1", status: "connected" };
const meta = {
  kind: "down" as const,
  name: "report",
  localPath: "/local/report",
  remotePath: "/remote/report",
  targetDir: "/local",
  sessionId: session.sftpSessionId,
  hostId: session.hostId,
  replace: null,
};
const start = () => queuedTransfer(1, meta, 0);
const started: TransferEvent = { type: "started", transferId: "f1" };
const cancel: TransferEvent = { type: "cancel" };
const rejected: TransferEvent = { type: "rejected", message: "Could not start" };
const failedCancel: TransferEvent = { type: "cancelFailed", message: "Could not cancel" };
function progress(
  state: TransferState,
  transferred: number,
  errorMessage: string | null = null,
  total: number | null = 20,
): TransferEvent {
  return { type: "progress", progress: { transferId: "f1", state, transferred, total, errorMessage } };
}

test("the channel can name and complete a download before the invoke resolves", () => {
  const row = start();
  assert.equal(row.name, "report");
  assert.equal(row.transferId, null);
  const done = updateTransfer(row, progress("completed", 20, "Check backup"), 20);
  assert.equal(done.transferId, "f1");
  assert.equal(done.kind, "down");
  assert.equal(done.state, "completed");
  assert.equal(done.errorMessage, "Check backup");
  assert.equal(updateTransfer(done, started, 30), done);
});

test("terminal state and its message survive late callbacks, start errors and clicks", () => {
  const events = [started, rejected, cancel, failedCancel, progress("running", 3),
    progress("failed", 2), progress("completed", 20), progress("cancelled", 5)];
  for (const final of [rejected, ...events.slice(5)]) {
    const done = updateTransfer(start(), final, 12);
    for (const late of events) {
      assert.equal(updateTransfer(done, late, 15), done);
    }
  }
});

test("the first ID and cancel request dispatch exactly once, in every order", () => {
  const running = progress("running", 2);
  for (const sequence of [
    [cancel, started, running], [cancel, running, started],
    [running, cancel, started], [started, cancel, running],
    [running, started, cancel], [started, running, cancel],
  ]) {
    let row: TransferRecord = start();
    const ids = [];
    for (const event of [...sequence, cancel, running, started]) {
      const after = updateTransfer(row, event, 2);
      const id = cancellationDue(row, after);
      if (id) ids.push(id);
      row = after;
    }
    assert.deepEqual(ids, ["f1"]);
    const done = updateTransfer(row, progress("completed", 20), 9);
    assert.equal(done.cancelRequested, false);
    assert.equal(done.state, "completed");
  }
});

test("completion before an ID prevents cancellation, and a rejected cancel permits retry", () => {
  const pending = updateTransfer(start(), cancel, 1);
  for (const final of [rejected, progress("completed", 20)]) {
    const done = updateTransfer(pending, final, 2);
    assert.equal(cancellationDue(pending, done), null);
    assert.equal(done.cancelRequested, false);
  }
  const running = updateTransfer(pending, started, 3);
  const retry = updateTransfer(running, failedCancel, 4);
  assert.equal(retry.cancelRequested, false);
  assert.equal(retry.errorMessage, "Could not cancel");
  assert.equal(cancellationDue(retry, updateTransfer(retry, cancel, 5)), "f1");
});

test("speed and progress use the most recent accepted amount and preserve a known total", () => {
  const row = updateTransfer(start(), progress("running", 10), 500);
  assert.equal(row.rate, 20);
  assert.equal(updateTransfer(row, progress("running", 3), 502), row);
  const newer = updateTransfer(row, progress("running", 15, null, null), 1000);
  assert.equal(newer.rate, 10);
  assert.equal(newer.total, 20);
  const stale = progress("running", 16);
  if (stale.type === "progress") stale.progress.transferId = "f2";
  assert.equal(updateTransfer(newer, stale, 1002), newer);
});

test("only failed and cancelled rows can retry on the connected host", () => {
  const reconnect = { ...session, sftpSessionId: "s2" };
  const done = updateTransfer(start(), progress("completed", 20), 1);
  for (const row of [start(), done]) assert.ok(retryBlocked(row, session));
  for (const event of [rejected, progress("cancelled", 9)]) {
    const failed = updateTransfer(start(), event, 8);
    assert.ok(retryBlocked(failed, null));
    assert.ok(retryBlocked(failed, { ...session, status: "error" }));
    assert.ok(retryBlocked(failed, { ...session, hostId: "other" }));
    assert.equal(retryBlocked(failed, reconnect), null);
    const approved = { ...failed, replace: { size: 9, modifiedAt: 7 } };
    assert.equal(retryBlocked(approved, session), null);
    assert.ok(retryBlocked(approved, reconnect)?.includes("confirm replacement"));
  }
});
