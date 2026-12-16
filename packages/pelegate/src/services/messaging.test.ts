import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { AgentLifecycle } from "../ports/records.ts";
import type { AgentMessageRequest } from "../ports/services.ts";
import {
  OWNER_SESSION_ID,
  serviceWorld,
  type ServiceWorld,
} from "../../test/support/service-harness.ts";
import { addAgent, writeAsk, writeResult } from "../../test/support/messaging-world.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { agentLabels } from "./shared/hc-labels.ts";
import { MessagingServiceImpl } from "./messaging.ts";

type After = { after(fn: () => unknown): void };

function build(t: After, patch?: Parameters<typeof settingsWith>[0]) {
  const w = serviceWorld({ settings: settingsWith(patch) });
  t.after(w.cleanup);
  const service = new MessagingServiceImpl({
    ...w.deps,
    store: w.store,
    evidence: w.evidence,
    hc: w.hc,
    notifier: w.notifier,
  });
  t.after(() => service.stop());
  return { w, service };
}

/** A live pi terminal carrying the agent's run label, recorded in its state. */
async function liveTerminal(w: ServiceWorld, label: string, runId: string) {
  const terminal = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: agentLabels({
      runId,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: w.identity.scopeId,
      label,
    }),
    outlive_parent: true,
    no_notify: true,
  });
  return terminal.address;
}

const say = (
  agent: string,
  message = "change direction",
  files?: string[],
): AgentMessageRequest => ({
  agent,
  message,
  ...(files ? { files } : {}),
});

function toChild(w: ServiceWorld, mailbox: string, kind: "steer" | "interrupt" | "reply") {
  return w.store.list(mailbox, [kind]);
}

test("steer writes a steer record for the active request and says written, with the record id (FM-06)", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker", { state: { terminalId: "t1" } });
  const out = await service.steer(say("worker", "focus on the parser"));
  assert.ok(out.ok);
  const stored = toChild(w, agent.mailbox, "steer");
  assert.equal(stored.length, 1);
  const record = stored[0]!.record;
  assert.equal(out.value.recordId, record.id);
  assert.equal(out.value.requestId, agent.requestId);
  assert.equal(out.value.label, "worker");
  assert.deepEqual(out.value.attachments, []);
  assert.equal(record.kind, "steer");
  assert.equal(record.requestId, agent.requestId);
  assert.equal(record.runId, agent.runId);
  assert.equal(record.ownerSessionId, OWNER_SESSION_ID);
  assert.equal(record.terminalId, "t1");
  assert.equal(record.text, "focus on the parser", "a file-less message is stored unchanged");
  assert.deepEqual(
    Object.keys(out.value).sort(),
    ["attachments", "label", "recordId", "requestId"],
    "the receipt claims nothing about delivery",
  );
});

test("FM-33: steering is accepted in every non-terminal lifecycle state", async (t) => {
  const { w, service } = build(t);
  const states: AgentLifecycle[] = ["starting", "accepted", "running", "awaiting-owner"];
  for (const lifecycle of states) {
    const agent = await addAgent(w, `agent-${lifecycle}`, { lifecycle });
    const out = await service.steer(say(agent.label));
    assert.ok(out.ok, `${lifecycle} accepts a steer`);
  }
});

test("steering a settled or exited agent is not_live and names how to continue", async (t) => {
  const { w, service } = build(t);
  for (const lifecycle of ["settled", "exited"] as const) {
    const agent = await addAgent(w, lifecycle, { lifecycle });
    const out = await service.steer(say(agent.label));
    assert.ok(!out.ok);
    assert.equal(out.error.code, "not_live");
    assert.match(out.error.message, new RegExp(lifecycle));
    assert.match(out.error.action, /resume_agent/);
    assert.deepEqual(toChild(w, agent.mailbox, "steer"), [], "nothing was written");
  }
});

test("an agent with no active request yet is not_live with a wait action", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "early", {
    lifecycle: "starting",
    state: { activeRequestId: undefined },
    withRequest: false,
  });
  const out = await service.steer(say("early"));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "not_live");
  assert.match(out.error.action, /accepted its task/);
  assert.deepEqual(toChild(w, agent.mailbox, "steer"), []);
});

test("an unknown label or another owner's agent is not_found with a list_agents action (R13)", async (t) => {
  const { w, service } = build(t);
  await addAgent(w, "theirs", { state: { ownerSessionId: "someone-else" } });
  for (const label of ["nobody", "theirs"]) {
    const out = await service.steer(say(label));
    assert.ok(!out.ok);
    assert.equal(out.error.code, "not_found");
    assert.match(out.error.action, /list_agents/);
  }
});

test("an empty message is invalid_request and writes nothing", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker");
  const out = await service.steer(say("worker", "   "));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "invalid_request");
  assert.deepEqual(toChild(w, agent.mailbox, "steer"), []);
});

test("reply needs the pending ask: no_pending_ask without one, and a record with its askId with one", async (t) => {
  const { w, service } = build(t);
  const none = await addAgent(w, "quiet");
  const refused = await service.reply(say("quiet", "yes"));
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "no_pending_ask");
  assert.match(refused.error.action, /steer_agent/);
  assert.deepEqual(toChild(w, none.mailbox, "reply"), []);

  const asking = await addAgent(w, "asking", { lifecycle: "awaiting-owner" });
  const ask = await writeAsk(w, asking, { question: "which file?" });
  const state = w.store.readState(asking.mailbox)!;
  w.store.writeState(asking.mailbox, { ...state, pendingAskId: ask.record.id });
  const out = await service.reply(say("asking", "use a.ts"));
  assert.ok(out.ok);
  const record = toChild(w, asking.mailbox, "reply")[0]!.record;
  assert.equal(record.kind, "reply");
  assert.equal(record.askId, ask.record.id);
  assert.equal(record.requestId, ask.record.requestId);
  assert.equal(out.value.recordId, record.id);
});

test("reply is refused for a settled agent even when a stale ask id remains", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "done", {
    lifecycle: "settled",
    state: { pendingAskId: w.ids.uuid() },
  });
  const out = await service.reply(say("done", "late answer"));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "not_live");
  assert.deepEqual(toChild(w, agent.mailbox, "reply"), []);
});

test("interrupt writes the record, then sends terminal.interrupt and returns hc's result (F10)", async (t) => {
  const { w, service } = build(t);
  const runId = (await addAgent(w, "probe")).runId;
  const terminal = await liveTerminal(w, "worker", runId);
  const agent = await addAgent(w, "worker", {
    state: { terminalId: terminal, coreId: "fake-core" },
  });
  let recordsAtInterrupt = -1;
  const original = w.hc.interrupt.bind(w.hc);
  w.hc.interrupt = (id, params, signal) => {
    recordsAtInterrupt = toChild(w, agent.mailbox, "interrupt").length;
    return original(id, params, signal);
  };
  const out = await service.interrupt(say("worker", "stop and do X instead"));
  assert.ok(out.ok);
  assert.deepEqual(out.value.hc, { key: "esc", outcome: "stopped" });
  assert.equal(recordsAtInterrupt, 1, "the record is on disk before the key is sent");
  const sent = w.hc.callsTo("terminal.interrupt");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.params.terminal, terminal);
  assert.equal(toChild(w, agent.mailbox, "interrupt")[0]!.record.id, out.value.recordId);
});

test("interrupt without a terminal id only writes the record; a gone terminal does the same", async (t) => {
  const { w, service } = build(t);
  const noTerminal = await addAgent(w, "plain");
  const first = await service.interrupt(say("plain"));
  assert.ok(first.ok);
  assert.equal(first.value.hc, undefined);
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 0);

  const gone = await addAgent(w, "gone", { state: { terminalId: "t-missing" } });
  const second = await service.interrupt(say("gone"));
  assert.ok(second.ok);
  assert.equal(second.value.hc, undefined);
  assert.equal(toChild(w, gone.mailbox, "interrupt").length, 1);
  assert.equal(toChild(w, noTerminal.mailbox, "interrupt").length, 1);
});

test("interrupt refuses to press a key in a terminal that is not this run's, naming the written record", async (t) => {
  const { w, service } = build(t);
  const terminal = await liveTerminal(w, "worker", "99999999-9999-4999-8999-999999999999");
  const agent = await addAgent(w, "worker", { state: { terminalId: terminal } });
  const out = await service.interrupt(say("worker"));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "not_live");
  const recordId = toChild(w, agent.mailbox, "interrupt")[0]!.record.id;
  assert.ok(out.error.message.includes(recordId));
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 0, "no key was sent");
});

test("interrupt refuses across hc cores (R17)", async (t) => {
  const { w, service } = build(t);
  const probe = await addAgent(w, "probe");
  const terminal = await liveTerminal(w, "worker", probe.runId);
  await addAgent(w, "worker", { state: { terminalId: terminal, coreId: "another-core" } });
  const out = await service.interrupt(say("worker"));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "not_live");
  assert.match(out.error.message, /another-core/);
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 0);
});

test("an hc failure after the record was written is hc_unavailable and says the record exists", async (t) => {
  const { w, service } = build(t);
  const probe = await addAgent(w, "probe");
  const terminal = await liveTerminal(w, "worker", probe.runId);
  const agent = await addAgent(w, "worker", { state: { terminalId: terminal } });
  w.hc.failOnce("terminal.interrupt", { kind: "unavailable", message: "core restarting" });
  const out = await service.interrupt(say("worker"));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "hc_unavailable");
  const recordId = toChild(w, agent.mailbox, "interrupt")[0]!.record.id;
  assert.ok(out.error.message.includes(recordId));
  assert.match(out.error.message, /core restarting/);
  assert.match(out.error.action, /hc server start/);
});

test("FM-10/11 note: messaging only needs hello, get and interrupt from hc (no terminal.send)", async (t) => {
  const { w, service } = build(t);
  const probe = await addAgent(w, "probe");
  const terminal = await liveTerminal(w, "worker", probe.runId);
  await addAgent(w, "worker", { state: { terminalId: terminal, coreId: "fake-core" } });
  await service.steer(say("worker"));
  await service.interrupt(say("worker"));
  const methods = new Set(w.hc.calls.map((c) => c.method));
  methods.delete("terminal.run");
  assert.deepEqual([...methods].sort(), ["hello", "terminal.get", "terminal.interrupt"]);
});

// -- attachments -------------------------------------------------------------------------------

test("a small text file is embedded and stored inline; the boundary token comes from IdGen", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker");
  const file = join(w.dir, "notes.txt");
  writeFileSync(file, "line one\nline two\n");
  const issuedBefore = w.ids.issued.length;
  const out = await service.steer(say("worker", "read this", [file]));
  assert.ok(out.ok);
  const record = toChild(w, agent.mailbox, "steer")[0]!.record;
  assert.match(record.text, /^<file name="[^"]*notes\.txt" bytes="18" boundary="/);
  const boundary = /boundary="([0-9a-f-]{36})"/.exec(record.text)![1]!;
  assert.ok(w.ids.issued.slice(issuedBefore).includes(boundary), "the boundary is an issued uuid");
  assert.ok(record.text.includes("line two"));
  assert.ok(record.text.endsWith("Steer:\nread this"));
  assert.equal(out.value.attachments.length, 1);
  assert.equal(out.value.attachments[0]!.type, "inline");
  assert.deepEqual(record.attachments, out.value.attachments);
});

test("a file over the inline limit is kept as an evidence snapshot and referenced", async (t) => {
  const { w, service } = build(t, { mailbox: { inlineAttachmentLimitBytes: 1024 } });
  const agent = await addAgent(w, "worker");
  const file = join(w.dir, "big.txt");
  writeFileSync(file, "x".repeat(2000));
  const out = await service.steer(say("worker", "see file", [file]));
  assert.ok(out.ok);
  const attachment = out.value.attachments[0]!;
  assert.equal(attachment.type, "file");
  assert.ok(attachment.type === "file" && attachment.bytes === 2000);
  const record = toChild(w, agent.mailbox, "steer")[0]!.record;
  assert.match(record.text, /<file name="[^"]*big\.txt" bytes="2000" \/>/);
  assert.ok(!record.text.includes("xxxxxxxx"), "the content is not embedded");
  if (attachment.type === "file") {
    const page = await w.evidence.readPage(attachment.evidenceId, {});
    assert.ok(page.text.startsWith("xxxx"), "the snapshot is readable through the evidence store");
  }
});

test("a result ref is attached as a binding to the stored result", async (t) => {
  const { w, service } = build(t);
  const other = await addAgent(w, "researcher");
  const stored = await writeResult(w, other, { text: "the research" });
  await addAgent(w, "worker");
  const out = await service.steer(
    say("worker", "build on this", ["result:researcher#" + stored.seq]),
  );
  assert.ok(out.ok);
  const attachment = out.value.attachments[0]!;
  assert.equal(attachment.type, "result");
  if (attachment.type === "result") {
    assert.equal(attachment.binding.ref, `result:researcher#${stored.seq}`);
    assert.equal(attachment.binding.canonicalRef, `${w.identity.scopeId}/researcher#${stored.seq}`);
  }
});

test("an unknown result ref is not_found and writes nothing", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker");
  const out = await service.steer(say("worker", "x", ["result:ghost#4"]));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "not_found");
  assert.match(out.error.action, /ref/);
  assert.deepEqual(toChild(w, agent.mailbox, "steer"), []);
});

test("a missing or binary file is invalid_request naming the file and the action", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker");
  const binary = join(w.dir, "blob.bin");
  writeFileSync(binary, Buffer.from([0, 1, 2, 255]));
  for (const path of [join(w.dir, "absent.txt"), binary]) {
    const out = await service.steer(say("worker", "x", [path]));
    assert.ok(!out.ok, path);
    assert.equal(out.error.code, "invalid_request");
    assert.ok(out.error.message.includes(path));
    assert.match(out.error.action, /UTF-8 text file/);
  }
  assert.deepEqual(toChild(w, agent.mailbox, "steer"), []);
});

test("a file over the evidence snapshot limit is too_large", async (t) => {
  const { w, service } = build(t, { evidence: { snapshotMaxBytes: 4096 } });
  await addAgent(w, "worker");
  const file = join(w.dir, "huge.txt");
  writeFileSync(file, "y".repeat(5000));
  const out = await service.steer(say("worker", "x", [file]));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "too_large");
  assert.match(out.error.action, /snapshotMaxBytes/);
});

test("a message over mailbox.payloadLimitBytes is too_large, before and after file rendering", async (t) => {
  const { w, service } = build(t, { mailbox: { payloadLimitBytes: 1024 } });
  const agent = await addAgent(w, "worker");
  const out = await service.steer(say("worker", "z".repeat(2000)));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "too_large");
  assert.equal(out.error.detail?.limit, 1024);
  assert.deepEqual(toChild(w, agent.mailbox, "steer"), []);
});

test("a record the store refuses as too large is too_large with the limit named", async (t) => {
  // The body fits payloadLimitBytes, but the whole record (envelope fields included) does not fit
  // protocolLimitBytes: only the store's own check can catch that.
  const { w, service } = build(t, { mailbox: { protocolLimitBytes: 1200 } });
  const agent = await addAgent(w, "worker");
  const out = await service.steer(say("worker", "w".repeat(1000)));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "too_large");
  assert.match(out.error.message, /protocolLimitBytes/);
  assert.match(out.error.action, /raise the mailbox limits/);
  assert.deepEqual(toChild(w, agent.mailbox, "steer"), [], "nothing half-written");
});

test("a store failure is io and says nothing was written", async (t) => {
  const { w, service } = build(t);
  await addAgent(w, "worker");
  w.store.append = (() => {
    throw new Error("EACCES: permission denied");
  }) as typeof w.store.append;
  const out = await service.steer(say("worker"));
  assert.ok(!out.ok);
  assert.equal(out.error.code, "io");
  assert.match(out.error.message, /Nothing was written/);
  assert.match(out.error.message, /EACCES/);
});

test("an aborted call writes nothing", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker");
  const controller = new AbortController();
  controller.abort();
  const out = await service.steer(say("worker"), controller.signal);
  assert.ok(!out.ok);
  assert.equal(out.error.code, "aborted");
  assert.deepEqual(toChild(w, agent.mailbox, "steer"), []);
});

test("identical messages are two records with different ids (FM-03)", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker");
  const a = await service.steer(say("worker", "same words"));
  const b = await service.steer(say("worker", "same words"));
  assert.ok(a.ok && b.ok);
  assert.notEqual(a.value.recordId, b.value.recordId);
  assert.equal(toChild(w, agent.mailbox, "steer").length, 2);
});

test("every operation is traced, and failures end as errors", async (t) => {
  const { w, service } = build(t);
  await addAgent(w, "worker");
  await service.steer(say("worker"));
  await service.steer(say("nobody"));
  const ends = w.trace.events.filter((e) => e.phase === "end" && e.op === "steer");
  assert.deepEqual(
    ends.map((e) => e.outcome),
    ["ok", "error"],
  );
  assert.equal(ends[1]!.fields?.code, "not_found");
});

test("start and stop drive the owner watcher: a result is delivered, and stop ends it", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "worker");
  await writeResult(w, agent, { text: "all done" });
  await service.start();
  assert.equal(w.notifier.delivered.length, 1);
  await service.stop();
  assert.equal(w.clock.pending, 0);
  await service.stop();
});
