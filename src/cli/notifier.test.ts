import assert from "node:assert/strict";
import test from "node:test";
import type { Logger, OwnerNotice } from "../ports/runtime.ts";
import {
  FirstNoticeNotifier,
  REFUSAL_CAUSE,
  withoutRefusalAlerts,
  withoutRefusalLogs,
} from "./notifier.ts";

const notice = (content: string): OwnerNotice => ({ kind: "peerMessage", content });

function armed(write: (n: OwnerNotice) => void = () => {}): FirstNoticeNotifier {
  const n = new FirstNoticeNotifier(() => {});
  n.arm(write);
  return n;
}

test("the first notice is written, then resolves `first` and fires the receipt", async () => {
  const written: string[] = [];
  const n = armed((x) => written.push(x.content));
  let receipts = 0;
  n.deliver(notice("one"), () => receipts++);
  assert.equal((await n.first).content, "one");
  assert.deepEqual(written, ["one"]);
  assert.equal(receipts, 1);
});

test("a failed write throws, gives no receipt, and leaves the notifier ready for the retry", async () => {
  let fail = true;
  const written: string[] = [];
  const n = armed((x) => {
    if (fail) throw new Error("EPIPE");
    written.push(x.content);
  });
  let receipts = 0;
  assert.throws(() => n.deliver(notice("one"), () => receipts++), /EPIPE/);
  assert.equal(receipts, 0);
  assert.equal(n.delivered, undefined);
  fail = false;
  n.deliver(notice("one"), () => receipts++);
  assert.deepEqual(written, ["one"]);
  assert.equal(receipts, 1);
});

test("delivering before the output is armed throws with a cause and an action", () => {
  const n = new FirstNoticeNotifier(() => {});
  assert.throws(() => n.deliver(notice("one")), /no output armed.*Action:/);
});

test("a second notice is refused with a cause and an action, is not written, and gets no receipt", async () => {
  const written: string[] = [];
  const n = armed((x) => written.push(x.content));
  n.deliver(notice("one"));
  let receipts = 0;
  assert.throws(() => n.deliver(notice("two"), () => receipts++), /already received.*Action:/);
  assert.equal(receipts, 0);
  assert.deepEqual(written, ["one"]);
  assert.equal((await n.first).content, "one");
});

test("alerts reach the injected sink", () => {
  const seen: string[] = [];
  new FirstNoticeNotifier((text, level) => seen.push(`${level}:${text}`)).alert("boom", "error");
  assert.deepEqual(seen, ["error:boom"]);
});

test("withoutRefusalAlerts drops the refusal and passes other alerts", () => {
  const seen: string[] = [];
  const alert = withoutRefusalAlerts((text) => seen.push(text));
  alert(`could not deliver: Error: ${REFUSAL_CAUSE} Action: x`, "error");
  alert("settings are broken", "warning");
  assert.deepEqual(seen, ["settings are broken"]);
});

test("withoutRefusalLogs drops the refusal warning and passes other warnings", () => {
  const seen: string[] = [];
  const base: Logger = {
    debug() {},
    info() {},
    warn: (m) => seen.push(m),
    error() {},
  };
  const logger = withoutRefusalLogs(base);
  logger.warn("peers: notifier rejected a peer message", { error: `Error: ${REFUSAL_CAUSE}` });
  logger.warn("peers: notifier rejected a peer message", { error: "Error: EPIPE" });
  logger.warn("no fields");
  assert.deepEqual(seen, ["peers: notifier rejected a peer message", "no fields"]);
});
