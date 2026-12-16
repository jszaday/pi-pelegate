// Scenario 9: duplicate and out-of-order events and records. Dedupe is by record id only: the same
// record twice is delivered once, two identical payloads with different ids are both delivered.

import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerMessageRecord } from "../../src/ports/records.ts";
import { expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

test("identical payloads with different ids are both delivered; a repeated id is delivered once", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const delegated = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();

  expectOk(await child.runtime.notifyOwner({ text: "same words" }));
  expectOk(await child.runtime.notifyOwner({ text: "same words" }));
  await world.flush(6);
  assert.equal(world.seenOf("ownerMessage").length, 2, "two ids, two deliveries");

  // The same record id appended twice (a retried write): one delivery.
  const record: OwnerMessageRecord = {
    version: 1,
    kind: "ownerMessage",
    id: world.w.ids.uuid(),
    runId: delegated.runId,
    ownerSessionId: world.w.identity.sessionId,
    scopeId: world.w.identity.scopeId,
    label: "scout",
    createdAt: world.w.clock.now(),
    requestId: delegated.requestId,
    piSessionId: delegated.sessionId,
    text: "retried write",
  };
  await world.w.store.append(child.mailbox, "ownerMessage", record);
  await world.w.store.append(child.mailbox, "ownerMessage", record);
  await world.flush(8);
  assert.equal(
    world.seenOf("ownerMessage").filter((n) => n.content.includes("retried write")).length,
    1,
    "the repeated id is delivered once",
  );
  assert.equal(world.seenOf("ownerMessage").length, 3);
});

test("records are delivered in sequence order whatever their timestamps say", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const delegated = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  const base = {
    version: 1 as const,
    kind: "ownerMessage" as const,
    runId: delegated.runId,
    ownerSessionId: world.w.identity.sessionId,
    scopeId: world.w.identity.scopeId,
    label: "scout",
    requestId: delegated.requestId,
    piSessionId: delegated.sessionId,
  };
  const now = world.w.clock.now();
  await world.w.store.append(child.mailbox, "ownerMessage", {
    ...base,
    id: world.w.ids.uuid(),
    createdAt: now + 5000,
    text: "first written",
  });
  await world.w.store.append(child.mailbox, "ownerMessage", {
    ...base,
    id: world.w.ids.uuid(),
    createdAt: now - 5000,
    text: "second written",
  });
  await world.flush(6);
  const texts = world
    .seenOf("ownerMessage")
    .map((n) => (/first written|second written/.exec(n.content) ?? [])[0]);
  assert.deepEqual(texts, ["first written", "second written"]);
});

test("duplicate hc finished and removed events settle the agent once", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const first = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  world.w.hc.exit(first.terminalId, { exit_code: 1 });
  for (let i = 0; i < 3; i++)
    world.w.hc.emit({
      type: "finished",
      terminal: first.terminalId,
      data: { reason: "exited", exit_code: 1, signal: null },
    });
  world.w.hc.injectMissed();
  await world.flush(8);
  // Close on result may already have removed the finished terminal once the exit was consumed.
  if (world.w.hc.peek(first.terminalId) !== undefined) {
    await world.w.hc.kill(first.terminalId);
    await world.w.hc.rm(first.terminalId);
  }
  world.w.hc.emit({ type: "removed", terminal: first.terminalId, data: {} });
  await world.flush(8);
  await world.owner.status.refresh();
  await world.flush(8);
  assert.equal(world.w.store.list(child.mailbox, ["result"]).length, 1);
  assert.equal(world.seenOf("result").length, 1);
  assert.equal(world.seen().length, 1);
  assert.deepEqual(world.w.logger.at("error"), []);
});
