import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import type { OwnerNotice } from "../ports/runtime.ts";
import { FileQueue } from "./claude-queue.ts";
import {
  FreehandOwnerNotifier,
  parseOutbox,
  type OutboxRecord,
} from "./freehand-owner-notifier.ts";
import { FreehandWebError } from "./freehand-web-client.ts";

const notice = (content: string, wake?: boolean): OwnerNotice => ({
  kind: "result",
  content,
  ...(wake === undefined ? {} : { wake }),
});
const retryable = () =>
  new FreehandWebError("busy. Action: wait.", { status: 409, retryable: true });
const permanent = () =>
  new FreehandWebError("token rejected. Action: restart.", { status: 403, retryable: false });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fh-notifier-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outbox = new FileQueue<OutboxRecord>({
    directory: join(dir, "outbox"),
    parse: parseOutbox,
    anchor: dir,
  });
  const clock = new FakeClock(0);
  const posts: string[] = [];
  const script: (Error | "wait" | undefined)[] = [];
  const gates: (() => void)[] = [];
  const alerts: string[] = [];
  const fatal: FreehandWebError[] = [];
  const notifier = new FreehandOwnerNotifier({
    post: async (text) => {
      const next = script.shift();
      if (next === "wait") await new Promise<void>((resolve) => gates.push(resolve));
      else if (next !== undefined) throw next;
      posts.push(text);
    },
    outbox,
    clock,
    logger: new CapturingLogger(),
    alert: (text, level) => alerts.push(`${level}: ${text}`),
    retryMinMs: 100,
    retryMaxMs: 400,
    onFatal: (e) => fatal.push(e),
  });
  const advance = async (ms: number) => {
    await tick();
    await clock.advanceAsync(ms);
    await tick();
  };
  return { outbox, clock, posts, script, gates, alerts, fatal, notifier, advance };
}

test("onDelivered is called only after the POST succeeded, never before", async (t) => {
  const f = fixture(t);
  f.script.push("wait");
  const receipts: string[] = [];
  f.notifier.deliver(notice("one"), () => receipts.push("delivered"));
  await tick();
  assert.deepEqual(receipts, [], "the POST is still in flight, so no receipt");
  assert.deepEqual(f.posts, []);
  f.gates[0]!();
  await tick();
  assert.deepEqual(f.posts, ["one"]);
  assert.deepEqual(receipts, ["delivered"]);
});

test("a retryable failure is retried with a doubling delay, reported once, and the receipt waits", async (t) => {
  const f = fixture(t);
  f.script.push(retryable(), retryable(), retryable());
  let delivered = 0;
  f.notifier.deliver(notice("one"), () => delivered++);
  await tick();
  assert.equal(delivered, 0);
  await f.advance(99);
  assert.equal(f.posts.length, 0);
  await f.advance(1); // first retry at 100, fails again, next delay 200
  await f.advance(199);
  assert.equal(delivered, 0);
  await f.advance(1); // second retry at 300 fails; next delay 400 (the cap)
  await f.advance(400);
  assert.deepEqual(f.posts, ["one"]);
  assert.equal(delivered, 1);
  const warnings = f.alerts.filter((a) => a.startsWith("warning"));
  assert.equal(warnings.length, 1, "one report per failure streak, not one per attempt");
  assert.match(warnings[0]!, /busy\. Action: wait\..*none is lost/s);
  assert.ok(f.alerts.some((a) => a.startsWith("info") && /delivered the held/.test(a)));
});

test("a failure retrying cannot fix fails the receipt, reports the action, stops the launcher and keeps the notice", async (t) => {
  const f = fixture(t);
  f.script.push(permanent());
  const seen: string[] = [];
  f.notifier.deliver(
    notice("one"),
    () => seen.push("delivered"),
    (e) => seen.push(`failed: ${(e as Error).message}`),
  );
  await tick();
  assert.deepEqual(seen, ["failed: token rejected. Action: restart."]);
  assert.equal(f.fatal.length, 1);
  assert.match(f.alerts.at(-1)!, /error: .*stay in their mailbox or outbox/);
  f.notifier.deliver(notice("two"), () => seen.push("delivered two"));
  await tick();
  assert.deepEqual(f.posts, [], "after a fatal failure nothing more is posted");
});

test("a peer message is durable before deliver returns, and its file is removed only after the 2xx", async (t) => {
  const f = fixture(t);
  f.script.push("wait");
  f.notifier.durable().deliver(notice("from a peer"));
  assert.deepEqual(
    f.outbox.list().map((e) => e.value.text),
    ["from a peer"],
    "on disk when deliver returned, before any POST",
  );
  await tick();
  assert.equal(f.outbox.list().length, 1, "still queued while the POST is in flight");
  f.gates[0]!();
  await tick();
  assert.deepEqual(f.posts, ["from a peer"]);
  assert.deepEqual(f.outbox.list(), []);
});

test("a launcher that died leaves the outbox, and resume posts it once", async (t) => {
  const f = fixture(t);
  f.outbox.append({ text: "left behind", kind: "peerMessage", at: 1 });
  f.notifier.resume();
  await tick();
  assert.deepEqual(f.posts, ["left behind"]);
  assert.deepEqual(f.outbox.list(), []);
});

test("a refused peer message stays in the outbox for the next start", async (t) => {
  const f = fixture(t);
  f.script.push(permanent());
  f.notifier.durable().deliver(notice("keep me"));
  await tick();
  assert.deepEqual(
    f.outbox.list().map((e) => e.value.text),
    ["keep me"],
  );
});

test("a failed outbox write throws, so the peer service keeps its record", (t) => {
  const f = fixture(t);
  const broken = new FreehandOwnerNotifier({
    post: async () => undefined,
    outbox: {
      append: () => {
        throw new Error("disk full");
      },
      list: () => [],
      remove: () => undefined,
    },
    clock: f.clock,
    logger: new CapturingLogger(),
    alert: () => undefined,
    retryMinMs: 1,
    retryMaxMs: 2,
  });
  assert.throws(() => broken.durable().deliver(notice("x")), /disk full/);
});

test("a notice that does not wake waits for a waking one and rides along with it, in order", async (t) => {
  const f = fixture(t);
  const receipts: string[] = [];
  f.notifier.deliver(notice("quiet", false), () => receipts.push("quiet"));
  await tick();
  assert.deepEqual(f.posts, []);
  f.notifier.deliver(notice("loud"), () => receipts.push("loud"));
  await tick();
  assert.deepEqual(f.posts, ["quiet\n\nloud"]);
  assert.deepEqual(receipts, ["quiet", "loud"]);
});

test("close drops what is pending without calling any receipt", async (t) => {
  const f = fixture(t);
  f.script.push(retryable());
  const seen: string[] = [];
  f.notifier.deliver(
    notice("one"),
    () => seen.push("delivered"),
    () => seen.push("failed"),
  );
  await tick();
  f.notifier.close();
  await f.advance(10_000);
  assert.deepEqual(seen, []);
  assert.deepEqual(f.posts, []);
});
