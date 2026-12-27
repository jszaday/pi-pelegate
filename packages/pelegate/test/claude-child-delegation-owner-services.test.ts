// Delegated Claude child: owner services that fail to start, and what holds its result.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { openChildWake } from "../src/adapters/claude-owner-notifier.ts";
import type { ChildOwner } from "../src/cli/mcp-tools.ts";
import { FileQueue } from "../src/adapters/claude-queue.ts";
import { MessagingServiceImpl } from "../src/services/messaging.ts";
import { CoalescingNotifier } from "../src/services/owner-notices.ts";
import { ChildRuntime } from "../src/services/child-runtime.ts";
import { fail } from "../src/services/shared/outcome.ts";
import { harness, ownerToolsOf, answer, scans } from "./support/claude-child-delegation.ts";

const failingStart = (owner: ChildOwner): ChildOwner => ({
  ...owner,
  start: () => Promise.reject(new Error("no <socket>")),
});

const UNREACHABLE = "Reports from your agents cannot reach you";

const warnings = (h: Awaited<ReturnType<typeof harness>>) =>
  h.messages().filter((m) => m.text.startsWith("Warning: this agent could not start"));

test("owner services that do not start: delegation is refused, the owner is told once, the result goes", async (t) => {
  const h = await harness(t, openChildWake, { wrapOwner: failingStart });
  await h.begin();
  for (const name of ["delegate_agent", "list_agents"]) {
    const reply = await answer(h, name, { definition: "generalist", task: "x", label: "x" });
    assert.equal(reply.isError, true);
    assert.match(reply.text, /could not start the services.* Action: .* Cause: "no <socket>"$/);
  }
  assert.equal(h.runs.length, 0);
  assert.equal(h.count(UNREACHABLE), 0, "nothing was held, so there is nothing to wake for");
  await h.stop("final");
  h.verdict("final");
  await scans(h, 3);
  assert.equal(warnings(h).length, 1);
  assert.match(warnings(h)[0]!.text, /Cause: "no <socket>"$/);
  assert.doesNotMatch(warnings(h)[0]!.text, /not stopped/);
});

test("owner services that do not start after a restart: the held result goes, the agents are named and kept", async (t) => {
  let broken = false;
  const h = await harness(t, openChildWake, {
    wrapOwner: (owner) => (broken ? failingStart(owner) : owner),
  });
  await h.begin();
  const a = await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  h.notYet();
  await h.server().child.close();
  broken = true;
  await h.start();
  assert.equal((await h.rewake()).code, 2);
  assert.equal(h.count(UNREACHABLE), 1);
  await h.stop("final");
  h.verdict("final");
  assert.match(warnings(h)[0]!.text, /Still working and not stopped: kid-a\./);
  assert.notEqual(h.store.readState(a.mailbox)!.activeRequestId, undefined);
});

test("owner services that do not start: a warning that could not be sent is sent at a later scan", async (t) => {
  const refused = t.mock.method(ChildRuntime.prototype, "notifyOwner", async () =>
    fail("retired", "no", "wait"),
  );
  const h = await harness(t, openChildWake, { wrapOwner: failingStart });
  await h.begin();
  assert.equal(warnings(h).length, 0);
  refused.mock.restore();
  await scans(h, 2);
  assert.equal(warnings(h).length, 1);
});

test("owner services that fail partway through their start are stopped, so no report arrives", async (t) => {
  const h = await harness(t, openChildWake);
  await h.begin();
  const a = await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  await h.server().child.close();
  // The watcher of this agent's own agents is running when the start fails.
  const start = MessagingServiceImpl.prototype.start;
  t.mock.method(MessagingServiceImpl.prototype, "start", async function (this: object, s: never) {
    await start.call(this, s);
    throw new Error("no socket");
  });
  await h.start();
  assert.equal((await h.rewake()).code, 2);
  await h.report(a, "REPORT-A");
  await h.pass(10_000);
  await h.rewake();
  assert.equal(h.count("REPORT-A"), 0);
});

test("a wake text that cannot be queued does not lose the owner's warning", async (t) => {
  let broken = false;
  const h = await harness(t, openChildWake, {
    wrapOwner: (owner) => (broken ? failingStart(owner) : owner),
  });
  await h.begin();
  await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  await h.server().child.close();
  broken = true;
  const append = FileQueue.prototype.append;
  t.mock.method(FileQueue.prototype, "append", function (this: FileQueue<unknown>, v: unknown) {
    if (JSON.stringify(v).includes(UNREACHABLE)) throw new Error("disk full");
    return append.call(this, v);
  });
  await h.start();
  await scans(h, 3);
  assert.equal(warnings(h).length, 1);
});

test("an invalid settings snapshot gives no owner tools and names that cause", async (t) => {
  const h = await harness(t, openChildWake, { snapshot: { delegation: { maxAgentDepth: "x" } } });
  await h.start();
  assert.deepEqual(ownerToolsOf(h), []);
  const logged = h.w.logger.at("error").map((line) => line.message);
  assert.ok(logged.some((m) => /settings snapshot .* is invalid.* Cause: ".+"$/.test(m)));
  assert.ok(!logged.some((m) => m.includes("could not read the owner's bootstrap record")));
});

test("the result waits for a notice that is still to be merged", async (t) => {
  t.mock.method(CoalescingNotifier.prototype, "pending", () => 1);
  const h = await harness(t, openChildWake);
  await h.begin();
  await h.stop("final");
  assert.equal(h.results().length, 0);
});
