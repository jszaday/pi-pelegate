// Two pi processes on one owner session id, built through the real owner root rather than a
// hand-built OwnerWatcher. The root wires `claimDelivery` (a per-mailbox process lock under the
// data root's locks directory) into the watcher, so a record is delivered only by the process that
// holds the lock and is marked processed before the other looks again. The interleaving itself
// (inject, then mark) is tested with bare watchers in two-owners.test.ts; a root cannot reproduce
// it, because its coalescer returns before the mark. Here another "process" (this test) holds the
// delivery lock: neither root may deliver while it is held, and the record is delivered once after.

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { deliveryLockPath } from "../../src/runtime/owner-root.ts";
import { claimProcessLock } from "@jszaday/pelegate/store/lock";
import { rootWorld, type RootProcess } from "../support/root-world.ts";

const ANSWER = "the single answer";

test("two owner roots on one session id deliver a result record once, and not while another process holds the delivery lock", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("worker", {});
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  world.script = async (child) => {
    await gate;
    child.reply(ANSWER);
  };
  const a = await world.startOwner();
  const b = await world.startOwner();
  assert.equal(a.sessionId, b.sessionId, "both processes are the same owner session");
  const results = () =>
    [a, b].flatMap((p: RootProcess) =>
      p.pi.messages.filter((m) => m.customType === "pelegate-result"),
    );
  const out = await world.drive(
    a.pi.callTool("delegate_agent", { definition: "worker", task: "answer once" }),
  );
  assert.equal(out.isError, false, out.text);
  const launch = world.hc.callsTo("terminal.run").at(-1)!.params as { env: Record<string, string> };
  const mailbox = launch.env.PELEGATE_MAILBOX!;
  assert.ok(mailbox, "the child launch names its mailbox");

  const release = claimProcessLock(
    deliveryLockPath(join(world.agentDir, "pelegate", "locks"), mailbox),
  );
  open();
  for (let i = 0; i < 200; i++) {
    await world.settle();
    world.clock.advance(world.stepMs);
  }
  assert.equal(results().length, 0, "nothing is delivered while another process holds the lock");

  release();
  await world.until(() => results().length > 0);
  for (let i = 0; i < 100; i++) {
    await world.settle();
    world.clock.advance(world.stepMs);
  }
  assert.equal(results().length, 1, "the record is delivered once across both roots");
  assert.deepEqual(world.failures, []);
});
