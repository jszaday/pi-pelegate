import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerNotice } from "../ports/runtime.ts";
import { FirstNoticeNotifier } from "./notifier.ts";

const notice = (content: string): OwnerNotice => ({ kind: "peerMessage", content });

test("the first notice resolves `first` and fires the receipt", async () => {
  const n = new FirstNoticeNotifier(() => {});
  let receipts = 0;
  n.deliver(notice("one"), () => receipts++);
  assert.equal((await n.first).content, "one");
  assert.equal(receipts, 1);
});

test("a second notice is refused with a cause and an action, and gets no receipt", async () => {
  const n = new FirstNoticeNotifier(() => {});
  n.deliver(notice("one"));
  let receipts = 0;
  assert.throws(() => n.deliver(notice("two"), () => receipts++), /already received.*Action:/);
  assert.equal(receipts, 0);
  assert.equal((await n.first).content, "one");
});

test("alerts reach the injected sink", () => {
  const seen: string[] = [];
  new FirstNoticeNotifier((text, level) => seen.push(`${level}:${text}`)).alert("boom", "error");
  assert.deepEqual(seen, ["error:boom"]);
});
