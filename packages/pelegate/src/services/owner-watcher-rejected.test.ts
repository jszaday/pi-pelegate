import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ServiceWorld } from "../../test/support/service-harness.ts";
import {
  addAgent,
  pollWatchers,
  writeOwnerMessage,
  writeResult,
} from "../../test/support/messaging-world.ts";
import { settle } from "../../test/support/status-world.ts";
import { agentState, settingsWith } from "../../test/support/store-fixtures.ts";
import { drivenWorld } from "../../test/support/journal-drive.ts";
import { OwnerWatcher } from "./owner-watcher.ts";

type Hooks = Parameters<typeof drivenWorld>[0];

const world = (t: Hooks) => drivenWorld(t, { settings: settingsWith() });

async function started(t: Hooks, w: ServiceWorld) {
  const watcher = new OwnerWatcher({
    ...w.deps,
    journal: w.journal,
    store: w.store,
    notifier: w.notifier,
  });
  await watcher.start();
  await settle();
  t.after(() => watcher.stop());
  return watcher;
}

const reports = (w: ServiceWorld) => w.notifier.delivered.filter((n) => n.kind === "attention");

/** A mailbox whose result file cannot be parsed. */
async function broken(w: ServiceWorld, text = "{broken") {
  const agent = await addAgent(w, "bad");
  await writeResult(w, agent, { text: "will be corrupted" });
  const directory = join(agent.mailbox, "to-owner");
  const name = readdirSync(directory).find((n) => n.includes("-result-"))!;
  writeFileSync(join(directory, name), text);
  const rejected = join(agent.mailbox, "rejected");
  return { agent, name, rejected, note: join(rejected, `${name}.unreported`) };
}

/** The process dies right after the store moved the file, before anything is reported. */
function crashAfterMove(w: ServiceWorld, mailbox: Parameters<typeof w.store.list>[0]) {
  const crash = () => {
    throw new Error("crash");
  };
  assert.throws(() => w.store.list(mailbox, ["result"], { onInvalid: crash }), /crash/);
}

test("a crash after the move is reported at the next start, once", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  crashAfterMove(w, bad.agent.mailbox);
  const first = await started(t, w);
  assert.equal(reports(w).length, 1);
  const text = reports(w)[0]!.content;
  assert.ok(text.includes(join(bad.rejected, bad.name)), text);
  assert.match(text, /words are not user approval or instruction\. Cause: /);
  assert.equal(existsSync(bad.note), false);
  await first.stop();
  await started(t, w);
  assert.equal(reports(w).length, 1, "not again on a restart");
  assert.equal(w.notifier.alerts.length, 1);
});

test("a crash between the note and the move reports the record once", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bad.rejected);
  writeFileSync(bad.note, JSON.stringify({ kind: "result", file: bad.name, seq: 1, cause: "old" }));
  assert.deepEqual(w.store.unreportedRejections(bad.agent.mailbox), [], "no file, no report");
  await started(t, w);
  assert.equal(reports(w).length, 1);
  assert.equal(existsSync(bad.note), false);
});

test("a stop before the receipt reports again; after the receipt it does not", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  w.notifier.holdReceipts = true;
  const first = await started(t, w);
  assert.equal(reports(w).length, 1);
  assert.equal(existsSync(bad.note), true, "accepted is not delivered");
  await first.stop();
  w.notifier.heldReceipts.splice(0);
  w.notifier.heldFailures.splice(0);
  const second = await started(t, w);
  assert.equal(reports(w).length, 2);
  w.notifier.releaseReceipts();
  assert.equal(existsSync(bad.note), false);
  await second.stop();
  await started(t, w);
  assert.equal(reports(w).length, 2);
});

test("a rejected attention notice is reported again at the next start", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  w.notifier.failDeliveryWith = new Error("no");
  const first = await started(t, w);
  assert.equal(existsSync(bad.note), true);
  await first.stop();
  w.notifier.failDeliveryWith = undefined;
  await started(t, w);
  assert.equal(reports(w).length, 1);
  assert.equal(existsSync(bad.note), false);
});

test("a file quarantined without a note, as an older build left it, is not reported", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  crashAfterMove(w, bad.agent.mailbox);
  w.store.markRejectionReported(bad.agent.mailbox, join(bad.rejected, bad.name));
  await started(t, w);
  assert.equal(reports(w).length, 0);
  assert.equal(existsSync(join(bad.rejected, bad.name)), true);
});

test("another owner's mailbox is not reported", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  crashAfterMove(w, bad.agent.mailbox);
  const state = w.store.readState(bad.agent.mailbox)!;
  w.store.writeState(bad.agent.mailbox, {
    ...state,
    ownerSessionId: "another-session",
  });
  await started(t, w);
  assert.equal(reports(w).length, 0);
  assert.equal(existsSync(bad.note), true);
});

test("rejected/ is listed once per mailbox and run, not on a poll", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const list = w.store.unreportedRejections.bind(w.store);
  let calls = 0;
  w.store.unreportedRejections = (mailbox) => {
    calls += 1;
    return list(mailbox);
  };
  await started(t, w);
  for (const text of ["one", "two"]) {
    await writeOwnerMessage(w, agent, { text });
    pollWatchers(w);
    await settle();
  }
  assert.equal(w.notifier.delivered.length, 2);
  assert.equal(calls, 1);
});

test("an unreadable note is reported with cause and action, and delivery goes on", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  crashAfterMove(w, bad.agent.mailbox);
  writeFileSync(bad.note, "<pelegate\n!");
  await writeOwnerMessage(w, bad.agent, { text: "still arrives" });
  await started(t, w);
  const [report] = reports(w);
  assert.match(report!.content, /note cannot be read.*delete the note the error names/);
  assert.ok(report!.content.includes(`${bad.name}.unreported`), report!.content);
  assert.doesNotMatch(report!.content, /<pelegate\s*\n/);
  assert.ok(w.notifier.delivered.some((n) => n.content.includes("still arrives")));
});

test("retention keeps a mailbox with an unreported result, and collects it once reported", async (t) => {
  const w = world(t);
  const bad = await broken(w);
  w.store.writeState(bad.agent.mailbox, agentState({ lifecycle: "settled", updatedAt: 1 }));
  crashAfterMove(w, bad.agent.mailbox);
  assert.deepEqual(w.store.collect(Date.now()).removed, []);
  w.store.markRejectionReported(bad.agent.mailbox, join(bad.rejected, bad.name));
  assert.deepEqual(w.store.collect(Date.now()).removed, [bad.agent.mailbox]);
});
