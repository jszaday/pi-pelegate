// The whole owner-side chain, as the composition root wires it: owner watcher -> coalescing
// notifier -> pi notifier -> pi. Each piece has its own tests; this one proves they agree on the
// properties that cross their boundaries (FM-32 wake, FM-35 dialog deferral, FM-09 coalescing).

import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PiNotifier, type PiNotifierHost } from "../src/adapters/pi-notifier.ts";
import { CoalescingNotifier } from "@jszaday/pelegate/services/owner-notices";
import { OwnerWatcher } from "@jszaday/pelegate/services/owner-watcher";
import {
  addAgent,
  writeOwnerMessage,
  writeResult,
} from "@jszaday/pelegate/testing/messaging-world";
import { serviceWorld } from "@jszaday/pelegate/testing/service-harness";

function chain(t: { after(fn: () => unknown): void }) {
  const w = serviceWorld();
  t.after(w.cleanup);
  const sent: { customType: string; triggerTurn?: boolean; deliverAs?: string; content: string }[] =
    [];
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
  const pi = {
    sendMessage: (
      m: { customType: string; content: string },
      o?: { triggerTurn?: boolean; deliverAs?: string },
    ) => {
      sent.push({ customType: m.customType, content: m.content, ...o });
    },
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => undefined;
    },
  } as unknown as PiNotifierHost;
  let idle = true;
  const ctx = {
    isIdle: () => idle,
    ui: { notify: () => undefined },
  } as unknown as ExtensionContext;
  const piNotifier = new PiNotifier({
    pi,
    clock: w.clock,
    logger: w.logger,
    settings: () => w.settings,
  });
  piNotifier.attach();
  const coalescing = new CoalescingNotifier({
    inner: piNotifier,
    clock: w.clock,
    logger: w.logger,
    settings: () => w.settings,
  });
  const watcher = new OwnerWatcher({
    ...w.deps,
    journal: w.journal,
    store: w.store,
    notifier: coalescing,
  });
  t.after(async () => {
    await watcher.stop();
    await coalescing.stop();
  });
  const emit = (event: string) => handlers.get(event)?.forEach((h) => h({}, ctx));
  return { w, sent, watcher, emit, setIdle: (v: boolean) => (idle = v) };
}

test("FM-32: a child's result wakes an idle owner through the whole chain", async (t) => {
  const { w, sent, watcher, emit } = chain(t);
  emit("session_start");
  const agent = await addAgent(w, "worker");
  await watcher.start();
  await writeResult(w, agent, { text: "finished" });
  w.clock.advance(w.settings.mailbox.watchFallbackPollMs);
  assert.equal(sent.length, 0, "held for the coalescing window");
  w.clock.advance(w.settings.mailbox.noticeCoalesceMs);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.customType, "pelegate-result");
  assert.equal(sent[0]!.triggerTurn, true);
  assert.equal(sent[0]!.deliverAs, undefined, "idle: no deliverAs");
});

test("FM-09: several children settling together cost one injected message that still wakes", async (t) => {
  const { w, sent, watcher, emit } = chain(t);
  emit("session_start");
  const agents = await Promise.all(["a", "b", "c"].map((label) => addAgent(w, label)));
  await watcher.start();
  for (const agent of agents) await writeResult(w, agent, { text: `${agent.label} is done` });
  await writeOwnerMessage(w, agents[0]!, { text: "fyi" });
  w.clock.advance(w.settings.mailbox.watchFallbackPollMs);
  w.clock.advance(w.settings.mailbox.noticeCoalesceMs);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.triggerTurn, true);
  for (const label of ["a", "b", "c"]) assert.ok(sent[0]!.content.includes(`child:${label}`));
});

test("a streaming owner gets deliverAs, and an open dialog holds the notice (F3, FM-35)", async (t) => {
  const { w, sent, watcher, emit, setIdle } = chain(t);
  setIdle(false);
  emit("agent_start");
  emit("ui_prompt_start");
  const agent = await addAgent(w, "worker");
  await watcher.start();
  await writeResult(w, agent);
  w.clock.advance(w.settings.mailbox.watchFallbackPollMs);
  w.clock.advance(w.settings.mailbox.noticeCoalesceMs);
  assert.equal(sent.length, 0, "not injected into a pending question");
  emit("ui_prompt_end");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.deliverAs, "steer");
});
