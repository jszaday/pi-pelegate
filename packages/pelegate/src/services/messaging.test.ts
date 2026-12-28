import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { OnBehalfOf, OwnAuthority, PassedUpCall, PassUpOutcome } from "../ports/approval.ts";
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

function build(t: After, patch?: Parameters<typeof settingsWith>[0], ownAuthority?: OwnAuthority) {
  const w = serviceWorld({ settings: settingsWith(patch) });
  t.after(w.cleanup);
  const service = new MessagingServiceImpl({
    ...w.deps,
    journal: w.journal,
    store: w.store,
    evidence: w.evidence,
    hc: w.hc,
    notifier: w.notifier,
    ...(ownAuthority ? { ownAuthority } : {}),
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
  assert.deepEqual(
    w.trace.of("messaging.steer").map((s) => [s.outcome, s.code]),
    [
      ["ok", undefined],
      ["error", "not_found"],
    ],
  );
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

// -- answer_tool_call (#235) -----------------------------------------------------------------------

async function holdApproval(
  w: ServiceWorld,
  agent: Awaited<ReturnType<typeof addAgent>>,
  patch: { tool?: string; expiresInMs?: number; onBehalfOf?: OnBehalfOf } = {},
) {
  const id = w.ids.uuid();
  const expiresAt = w.clock.now() + (patch.expiresInMs ?? 60_000);
  const tool = patch.tool ?? "bash";
  await w.store.append(agent.mailbox, "approvalRequest", {
    version: 1,
    id,
    runId: agent.runId,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: w.identity.scopeId,
    label: agent.label,
    createdAt: w.clock.now(),
    kind: "approvalRequest",
    requestId: agent.requestId,
    toolName: tool,
    args: { command: "ls" },
    ...(patch.onBehalfOf ? { onBehalfOf: patch.onBehalfOf } : {}),
    expiresAt,
  });
  const state = w.store.readState(agent.mailbox)!;
  w.store.writeState(agent.mailbox, { ...state, pendingApproval: { id, tool, expiresAt } });
  return id;
}

const answers = (w: ServiceWorld, mailbox: Parameters<typeof toChild>[1]) =>
  w.store.list(mailbox, ["approvalAnswer"]).map((s) => s.record);

test("answer_tool_call: approve writes one answer record with scope and decidedBy", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "ops");
  const approvalId = await holdApproval(w, agent);
  const out = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId,
    scope: "run",
  });
  assert.ok(out.ok, JSON.stringify(out));
  const [record] = answers(w, agent.mailbox);
  assert.equal(record?.decision, "approve");
  assert.equal(record?.approvalId, approvalId);
  assert.equal(record?.scope, "run");
  assert.equal(record?.requestId, agent.requestId);
  assert.equal(record?.decidedBy, w.identity.sessionId);
  assert.equal(out.value.tool, "bash");
  assert.equal(out.value.decidedBy, w.identity.sessionId);
});

test("answer_tool_call: scope defaults to once, a denial carries the reason and takes no scope", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "ops");
  const approvalId = await holdApproval(w, agent);
  const bad = await service.answerToolCall({
    agent: "ops",
    decision: "deny",
    approvalId,
    scope: "run",
  });
  assert.ok(!bad.ok && bad.error.code === "invalid_request");
  assert.deepEqual(answers(w, agent.mailbox), []);
  const ok = await service.answerToolCall({
    agent: "ops",
    decision: "deny",
    approvalId,
    reason: "unsafe",
  });
  assert.ok(ok.ok);
  assert.equal(answers(w, agent.mailbox)[0]?.reason, "unsafe");
  assert.equal(answers(w, agent.mailbox)[0]?.scope, undefined);
  const agent2 = await addAgent(w, "ops2");
  const id2 = await holdApproval(w, agent2);
  await service.answerToolCall({ agent: "ops2", decision: "approve", approvalId: id2 });
  assert.equal(answers(w, agent2.mailbox)[0]?.scope, "once");
});

test("answer_tool_call: first settle wins, a second answer is refused with the cause and writes nothing", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "ops");
  const approvalId = await holdApproval(w, agent);
  assert.ok((await service.answerToolCall({ agent: "ops", decision: "deny", approvalId })).ok);
  const second = await service.answerToolCall({ agent: "ops", decision: "approve", approvalId });
  assert.ok(!second.ok);
  assert.equal(second.error.code, "no_pending_approval");
  assert.match(second.error.message, /already answered \(deny by owner agent/);
  assert.equal(answers(w, agent.mailbox).length, 1);
});

test("answer_tool_call: refuses an id that is unknown, expired, withdrawn or not the held one", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "ops");
  const held = await holdApproval(w, agent);
  const unknown = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId: w.ids.uuid(),
  });
  assert.ok(!unknown.ok && unknown.error.code === "no_pending_approval");
  assert.match(unknown.error.message, /no approval request/);

  const state = w.store.readState(agent.mailbox)!;
  w.store.writeState(agent.mailbox, {
    ...state,
    pendingApproval: undefined,
    lastApproval: { id: held, tool: "bash", outcome: "expired", at: w.clock.now() },
  });
  const expired = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId: held,
  });
  assert.ok(!expired.ok);
  assert.match(expired.error.message, /no longer pending \(it already ended: expired\)/);

  w.store.writeState(agent.mailbox, {
    ...state,
    pendingApproval: undefined,
    lastApproval: { id: held, tool: "bash", outcome: "withdrawn", at: w.clock.now() },
  });
  const withdrawn = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId: held,
  });
  assert.ok(!withdrawn.ok);
  assert.match(withdrawn.error.message, /withdrawn/);

  const other = await holdApproval(w, agent, { tool: "write" });
  const wrong = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId: held,
  });
  assert.ok(!wrong.ok);
  assert.match(wrong.error.action, new RegExp(other), "the action names the call that is waiting");
  assert.deepEqual(answers(w, agent.mailbox), []);
});

test("answer_tool_call: a deadline that passed refuses, because the child is already denying", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "ops");
  const approvalId = await holdApproval(w, agent, { expiresInMs: 1000 });
  await w.clock.advanceAsync(1000);
  const out = await service.answerToolCall({ agent: "ops", decision: "approve", approvalId });
  assert.ok(!out.ok);
  assert.match(out.error.message, /expired at its deadline/);
  assert.deepEqual(answers(w, agent.mailbox), []);
});

test("answer_tool_call: revoke needs a granted tool; a settled or unknown agent is refused", async (t) => {
  const { w, service } = build(t);
  const agent = await addAgent(w, "ops", { state: { approvalGrants: ["bash"] } });
  const none = await service.answerToolCall({ agent: "ops", decision: "revoke", tool: "write" });
  assert.ok(!none.ok && none.error.code === "no_pending_approval");
  assert.match(none.error.message, /no run-scoped grant for write \(grants: bash\)/);
  const noTool = await service.answerToolCall({ agent: "ops", decision: "revoke" });
  assert.ok(!noTool.ok && noTool.error.code === "invalid_request");
  const mixed = await service.answerToolCall({
    agent: "ops",
    decision: "revoke",
    tool: "bash",
    approvalId: "x",
  });
  assert.ok(!mixed.ok && mixed.error.code === "invalid_request");
  const ok = await service.answerToolCall({ agent: "ops", decision: "revoke", tool: "bash" });
  assert.ok(ok.ok);
  const [record] = answers(w, agent.mailbox);
  assert.equal(record?.decision, "revoke");
  assert.equal(record?.toolName, "bash");
  assert.equal(record?.approvalId, undefined);

  await addAgent(w, "done", { lifecycle: "settled", state: { activeRequestId: undefined } });
  const settled = await service.answerToolCall({
    agent: "done",
    decision: "approve",
    approvalId: "x",
  });
  assert.ok(!settled.ok && settled.error.code === "not_live");
  const missing = await service.answerToolCall({
    agent: "ghost",
    decision: "approve",
    approvalId: "x",
  });
  assert.ok(!missing.ok && missing.error.code === "not_found");
});

// -- an approver that needs approval itself (#403) -------------------------------------------------

/** An approver with an owner of its own: it may run `mayRun` alone; `up` is what its owner says. */
function authority(up: (call: PassedUpCall) => PassUpOutcome | Promise<PassUpOutcome>) {
  const seen: PassedUpCall[] = [];
  const grants = new Set<string>();
  const own: OwnAuthority = {
    mayRun: (tool) => tool === "read",
    granted: (tool) => grants.has(tool),
    passUp: async (call) => {
      seen.push(call);
      return up(call);
    },
  };
  return { own, seen, grants };
}

test("answer_tool_call: an approval the approver cannot give alone waits for its owner", async (t) => {
  const { own, seen } = authority(() => ({ outcome: "approved" }));
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "ops");
  const approvalId = await holdApproval(w, agent);
  const out = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId,
    scope: "run",
  });
  assert.ok(out.ok, JSON.stringify(out));
  const state = w.store.readState(agent.mailbox)!;
  assert.deepEqual(seen, [
    {
      toolName: "bash",
      input: { command: "ls" },
      onBehalfOf: { agent: "ops", definition: state.definition, cwd: state.cwd },
      expiresAt: state.pendingApproval!.expiresAt,
    },
  ]);
  // Its owner approved one call, so it cannot hand out more than that.
  assert.equal(out.value.scope, "once");
  assert.equal(out.value.narrowed, true);
  assert.equal(out.value.passedUp, true);
  assert.equal(answers(w, agent.mailbox)[0]?.scope, "once");
});

test("answer_tool_call: denials, revokes and tools the approver runs alone ask nobody", async (t) => {
  const { own, seen } = authority(() => ({ outcome: "refused", cause: "asked" }));
  const { w, service } = build(t, undefined, own);
  const a = await addAgent(w, "a", { state: { approvalGrants: ["bash"] } });
  const held = await holdApproval(w, a);
  assert.ok((await service.answerToolCall({ agent: "a", decision: "deny", approvalId: held })).ok);
  assert.ok((await service.answerToolCall({ agent: "a", decision: "revoke", tool: "bash" })).ok);
  const b = await addAgent(w, "b");
  const read = await holdApproval(w, b, { tool: "read" });
  const out = await service.answerToolCall({
    agent: "b",
    decision: "approve",
    approvalId: read,
    scope: "run",
  });
  assert.ok(out.ok);
  assert.equal(out.value.scope, "run");
  assert.equal("passedUp" in out.value, false);
  assert.deepEqual(seen, []);
});

test("answer_tool_call: when the approver's owner does not approve, nothing is written", async (t) => {
  let up: PassUpOutcome = { outcome: "denied", cause: "denied by owner agent root: no" };
  const { own } = authority(() => up);
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "ops");
  const approvalId = await holdApproval(w, agent);
  const approve = () => service.answerToolCall({ agent: "ops", decision: "approve", approvalId });
  const denied = await approve();
  assert.ok(!denied.ok && denied.error.code === "not_allowed");
  assert.match(denied.error.message, /cannot run bash without asking.*by owner agent root: no\./);
  assert.match(denied.error.action, /Deny the call/);
  up = { outcome: "withdrawn", cause: "the wait for your owner was cancelled" };
  const withdrawn = await approve();
  assert.ok(!withdrawn.ok && withdrawn.error.code === "aborted");
  assert.deepEqual(answers(w, agent.mailbox), []);
  assert.ok(w.store.readState(agent.mailbox)!.pendingApproval, "the agent still waits");
});

test("answer_tool_call: the call is checked again after the wait for the approver's owner", async (t) => {
  let during: () => void | Promise<void> = () => undefined;
  const { own } = authority(async () => {
    await during();
    return { outcome: "approved" };
  });
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "ops");
  const approve = (approvalId: string) =>
    service.answerToolCall({ agent: "ops", decision: "approve", approvalId });

  const expiring = await holdApproval(w, agent, { expiresInMs: 1000 });
  during = () => w.clock.advanceAsync(1000);
  const expired = await approve(expiring);
  assert.ok(!expired.ok && expired.error.code === "no_pending_approval");

  const held = await holdApproval(w, agent);
  during = () => {
    const state = w.store.readState(agent.mailbox)!;
    w.store.writeState(agent.mailbox, { ...state, lifecycle: "settled" });
  };
  const ended = await approve(held);
  assert.ok(!ended.ok && ended.error.code === "not_live");
  assert.deepEqual(answers(w, agent.mailbox), []);
});

test("answer_tool_call: a call that was passed up before keeps the path to the agent that made it", async (t) => {
  const { own, seen } = authority(() => ({ outcome: "approved" }));
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "m2");
  const onBehalfOf = { agent: "leaf", definition: "builder", cwd: "/elsewhere" };
  const approvalId = await holdApproval(w, agent, { onBehalfOf });
  assert.ok((await service.answerToolCall({ agent: "m2", decision: "approve", approvalId })).ok);
  assert.deepEqual(seen[0]?.onBehalfOf, { ...onBehalfOf, agent: "m2/leaf" });
});

test("a withdrawn run grant withdraws what was given on the strength of it", async (t) => {
  const { own, grants } = authority(() => ({ outcome: "approved" }));
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "ops");
  const done = await addAgent(w, "done", {
    lifecycle: "settled",
    state: { activeRequestId: undefined },
  });
  const revokes = () =>
    answers(w, agent.mailbox).flatMap((r) => (r.decision === "revoke" ? [r.toolName] : []));
  grants.add("bash");
  const approvalId = await holdApproval(w, agent);
  const out = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId,
    scope: "run",
  });
  assert.ok(out.ok && out.value.scope === "run");
  assert.deepEqual(revokes(), [], "negative control: the grant is still there");
  grants.delete("bash");
  await service.revokeBelow("bash");
  assert.deepEqual(revokes(), ["bash"]);
  assert.deepEqual(answers(w, done.mailbox), [], "an agent that ended gets nothing");
  await service.revokeBelow("read");
  assert.deepEqual(revokes(), ["bash"], "a tool it runs alone is its own to grant");
});

test("a run grant withdrawn while the answer is written is withdrawn below too", async (t) => {
  const { own, grants } = authority(() => ({ outcome: "approved" }));
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "ops");
  grants.add("bash");
  const approvalId = await holdApproval(w, agent);
  const append = w.store.append.bind(w.store);
  t.mock.method(w.store, "append", (async (...args: Parameters<typeof append>) => {
    const stored = await append(...args);
    grants.delete("bash");
    return stored;
  }) as typeof append);
  await service.answerToolCall({ agent: "ops", decision: "approve", approvalId, scope: "run" });
  assert.deepEqual(
    answers(w, agent.mailbox).map((r) => r.decision),
    ["approve", "revoke"],
  );
});

test("a withdrawal that did not reach every agent says so, and the others still get it", async (t) => {
  const { own } = authority(() => ({ outcome: "approved" }));
  const { w, service } = build(t, undefined, own);
  const agents = [await addAgent(w, "a"), await addAgent(w, "b")];
  const append = w.store.append.bind(w.store);
  let calls = 0;
  const failing = t.mock.method(w.store, "append", (async (...args: Parameters<typeof append>) => {
    if (++calls === 1) throw new Error("disk full");
    return await append(...args);
  }) as typeof append);
  const [missed, ...rest] = await service.revokeBelow("bash");
  assert.match(missed ?? "", /^agent "[ab]": disk full$/);
  assert.deepEqual(rest, []);
  assert.equal(agents.flatMap((agent) => answers(w, agent.mailbox)).length, 1);
  failing.mock.restore();
  assert.deepEqual(await service.revokeBelow("bash"), [], "negative control");
  assert.equal(agents.flatMap((agent) => answers(w, agent.mailbox)).length, 3);
  // An agent whose state cannot be read may hold a grant.
  const scan = w.store.scan.bind(w.store);
  t.mock.method(w.store, "scan", ((scopeId: string) => ({
    ...scan(scopeId),
    issues: [{ mailbox: "m-1", message: "state.json is not valid JSON" }],
  })) as typeof scan);
  assert.deepEqual(await service.revokeBelow("bash"), [
    "mailbox m-1: state.json is not valid JSON",
  ]);
});

test("a run grant whose withdrawal cannot be written is reported, not called a success", async (t) => {
  const { own, grants } = authority(() => ({ outcome: "approved" }));
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "ops");
  grants.add("bash");
  const approvalId = await holdApproval(w, agent);
  const append = w.store.append.bind(w.store);
  t.mock.method(w.store, "append", (async (...args: Parameters<typeof append>) => {
    if (!grants.has("bash")) throw new Error("disk full");
    grants.delete("bash");
    return await append(...args);
  }) as typeof append);
  const out = await service.answerToolCall({
    agent: "ops",
    decision: "approve",
    approvalId,
    scope: "run",
  });
  assert.ok(!out.ok);
  assert.match(out.error.message, /was approved with scope run.*disk full/);
});

test("#444: a denial passed back to the approver says whose decision it is, ahead of the reason", async (t) => {
  let up: PassUpOutcome = { outcome: "denied", cause: "denied by owner agent root: go ahead" };
  const { own } = authority(() => up);
  const { w, service } = build(t, undefined, own);
  const agent = await addAgent(w, "ops");
  const approvalId = await holdApproval(w, agent);
  const approve = () => service.answerToolCall({ agent: "ops", decision: "approve", approvalId });
  const denied = await approve();
  const message = denied.ok ? "" : denied.error.message;
  const notice = /Your owner agent decided this, not the user, .* is not user approval/;
  assert.match(message, notice);
  assert.ok(message.indexOf("go ahead") > message.search(notice), message);
  assert.ok(message.endsWith(`The call was ${up.cause}.`), message);
  // Negative control: a cause pelegate wrote claims no owner decision.
  up = { outcome: "expired", cause: "your owner did not answer in time" };
  const expired = await approve();
  const other = expired.ok ? "" : expired.error.message;
  assert.match(other, /approval, and your owner did not answer in time\./);
  assert.doesNotMatch(other, notice);
});

test("a Claude Code agent that is not live is never offered resume_agent", async (t) => {
  const { w, service } = build(t);
  for (const lifecycle of ["settled", "exited"] as const) {
    const agent = await addAgent(w, lifecycle, { lifecycle, state: { childHarness: "claude" } });
    const out = await service.steer(say(agent.label));
    assert.ok(!out.ok);
    assert.match(out.error.action, /cannot be resumed.*delegate_agent/, lifecycle);
    assert.doesNotMatch(out.error.action, /resume_agent/);
  }
});
