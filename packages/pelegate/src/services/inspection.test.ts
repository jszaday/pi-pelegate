import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  childIdentity,
  serviceWorld,
  type ServiceWorld,
} from "../../test/support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "../../test/support/status-world.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type {
  AgentDefinition,
  DefinitionCatalog,
  ResolvedDefinition,
} from "../ports/definitions.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import { AgentInspectionService } from "./inspection.ts";
import { StatusTrackerService } from "./status-tracker.ts";

type Patch = Parameters<typeof settingsWith>[0];

const definition = (
  name: string,
  frontmatter: AgentDefinition["frontmatter"] = {},
): ResolvedDefinition => ({
  name,
  path: `/defs/${name}.md`,
  origin: "global",
  frontmatter: { enabled: true, harness: "pi", ...frontmatter },
  body: "",
});

function setup(
  t: test.TestContext,
  patch?: Patch,
  options: {
    definitions?: ResolvedDefinition[];
    warnings?: string[];
    identity?: ReturnType<typeof childIdentity>;
  } = {},
) {
  const w = serviceWorld({
    settings: settingsWith(patch),
    ...(options.identity ? { identity: options.identity } : {}),
  });
  t.after(w.cleanup);
  const sessions = new FakeSessions();
  const tracker = new StatusTrackerService({
    ...w.deps,
    journal: w.journal,
    hc: w.hc,
    store: w.store,
    sessions,
    notifier: w.notifier,
  });
  t.after(() => tracker.stop());
  const catalog: DefinitionCatalog = {
    list: async () => ({
      definitions: options.definitions ?? [definition("scout", { description: "finds things" })],
      warnings: options.warnings ?? [],
    }),
    get: async () => undefined,
    plan: async () => ({ args: [], dispose: async () => {} }),
  };
  const evidence = new FileEvidenceStore({
    root: join(w.dir, "evidence"),
    settings: () => w.settings,
    clock: w.clock,
    ids: w.ids,
    resultText: (ref) => {
      const stored = resolveResultRef(w.store, w.identity.scopeId, ref);
      return stored?.record.text === undefined
        ? undefined
        : { text: stored.record.text, createdAt: stored.record.createdAt };
    },
  });
  const inspection = new AgentInspectionService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence,
    sessions,
    catalog,
    status: tracker,
  });
  return { w, sessions, tracker, inspection, evidence };
}

async function started(tracker: StatusTrackerService) {
  await tracker.start();
  await settle();
}

/** Launches an agent whose mailbox attaches `item`, so this owner may read it. */
async function attach(
  w: ServiceWorld,
  item: { id: string; name: string; sha256: string; bytes: number },
  patch: Parameters<typeof launchAgent>[1] = {},
) {
  const a = await launchAgent(w, patch);
  await w.store.append(a.mailbox, "steer", {
    version: 1,
    id: w.ids.uuid(),
    runId: a.runId,
    ownerSessionId: a.state.ownerSessionId,
    scopeId: a.state.scopeId,
    label: a.label,
    createdAt: w.clock.now(),
    kind: "steer",
    requestId: a.requestId!,
    text: "see file",
    attachments: [
      {
        type: "file",
        evidenceId: item.id,
        name: item.name,
        sha256: item.sha256,
        bytes: item.bytes,
      },
    ],
  });
  return a;
}

const failure = (outcome: { ok: boolean } & Record<string, unknown>) => {
  assert.equal(outcome.ok, false);
  return (outcome as unknown as { error: { code: string; message: string; action: string } }).error;
};

// -- list_agents -------------------------------------------------------------------------------

test("listAgents: merged statuses, enabled definitions, no models unless overrides are enabled", async (t) => {
  const { w, tracker, inspection } = setup(t, undefined, {
    definitions: [
      definition("scout", { description: "finds things", model: "m-1" }),
      definition("off", { enabled: false }),
      definition("cc", { harness: "claude" }),
    ],
  });
  await launchAgent(w);
  await started(tracker);
  const out = await inspection.listAgents();
  assert.ok(out.ok);
  assert.deepEqual(
    out.value.agents.map((a) => [a.label, a.liveness]),
    [["worker", "live"]],
  );
  assert.deepEqual(out.value.definitions, [
    {
      name: "scout",
      description: "finds things",
      origin: "global",
      enabled: true,
      harness: "pi",
      model: "m-1",
    },
    { name: "cc", origin: "global", enabled: true, harness: "claude" },
  ]);
  assert.equal("models" in out.value, false);
  assert.deepEqual(out.value.warnings, []);
});

test("listAgents: models are listed when model overrides are enabled", async (t) => {
  const { inspection } = setup(t, {
    delegation: { allowAgentModelOverrides: true, allowedAgentModels: ["a", "b"] },
  });
  const out = await inspection.listAgents();
  assert.ok(out.ok);
  assert.deepEqual(out.value.models, ["a", "b"]);
});

test("listAgents: a child sees only the definitions it may delegate to", async (t) => {
  const { inspection } = setup(t, undefined, {
    definitions: [definition("scout"), definition("builder")],
    identity: childIdentity({}, { allowedDefinitions: ["builder"] }),
  });
  const out = await inspection.listAgents();
  assert.ok(out.ok);
  assert.deepEqual(
    out.value.definitions.map((d) => d.name),
    ["builder"],
  );
});

test("listAgents: unreadable mailboxes, skipped definitions and an unreachable hc are warnings, not failures", async (t) => {
  const { w, tracker, inspection } = setup(t, undefined, {
    warnings: ["skipped /defs/x.md: too big"],
  });
  const bad = await launchAgent(w, { label: "bad" });
  await launchAgent(w, { label: "good" });
  writeFileSync(join(bad.mailbox, "state.json"), "{ nope");
  w.hc.failAlways("terminal.list", { kind: "connect" });
  w.hc.failAlways("server.status", { kind: "connect" });
  await started(tracker);
  const out = await inspection.listAgents();
  assert.ok(out.ok);
  assert.deepEqual(
    out.value.agents.map((a) => [a.label, a.liveness]),
    [["good", "unknown"]],
    "the readable agent stays listed with unknown liveness",
  );
  assert.ok(out.value.warnings.some((m) => /skipped \/defs\/x\.md/.test(m)));
  assert.ok(out.value.warnings.some((m) => m.includes(bad.mailbox) && /not listed/.test(m)));
  assert.ok(out.value.warnings.some((m) => /hc server start/.test(m)));
});

test("listAgents: the catalog failing is a warning with an empty definition list", async (t) => {
  const { w, tracker } = setup(t);
  const inspection = new AgentInspectionService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    catalog: {
      list: async () => {
        throw new Error("definition dir unreadable");
      },
      get: async () => undefined,
      plan: async () => ({ args: [], dispose: async () => {} }),
    },
    status: tracker,
  });
  const out = await inspection.listAgents();
  assert.ok(out.ok);
  assert.deepEqual(out.value.definitions, []);
  assert.ok(out.value.warnings.some((m) => /definition dir unreadable/.test(m)));
});

test("listAgents: an aborted call returns the aborted code", async (t) => {
  const { inspection } = setup(t);
  const abort = new AbortController();
  abort.abort();
  const out = await inspection.listAgents(abort.signal);
  assert.equal(failure(out).code, "aborted");
});

// -- inspect_agent -----------------------------------------------------------------------------

test("inspect: one bounded terminal.read, completeness and foreground reported (FM-65)", async (t) => {
  const { w, tracker, inspection } = setup(t, { inspect: { lines: 5, maxBytes: 1024 } });
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  w.hc.setReadText(a.term!.address, "l1\nl2\nl3\nl4\nl5\nl6\nl7", { screenRows: 1 });
  await started(tracker);
  const out = await inspection.inspect("worker");
  assert.ok(out.ok);
  assert.equal(
    out.value.screen,
    "l2\nl3\nl4\nl5\nl6\nl7",
    "the screen and inspect.lines of history",
  );
  assert.equal(out.value.complete, true);
  assert.equal(out.value.truncated, false);
  assert.equal(out.value.liveness, "live");
  assert.equal(out.value.activity, "working");
  assert.equal(out.value.terminalId, a.term!.address);
  assert.equal(out.value.foreground?.name, "pi");
  assert.equal(w.hc.callsTo("terminal.read").length, 1);
  assert.equal(w.hc.callsTo("terminal.read")[0]?.params.lines, 5);
  await inspection.inspect("worker");
  assert.equal(w.hc.callsTo("terminal.read").length, 2, "one read per call");
  await w.clock.advanceAsync(w.settings.health.inactivityMs);
  assert.equal(w.hc.callsTo("terminal.read").length, 2, "no read loop runs on its own");
});

test("inspect: the agent's own and tree usage come from the tracker; absent when unpublished", async (t) => {
  const { w, tracker, inspection } = setup(t);
  const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5 };
  const a = await launchAgent(w, { state: { usage } });
  await launchAgent(w, {
    label: "grandchild",
    ownerSessionId: a.state.piSessionId,
    state: { usage },
  });
  await launchAgent(w, { label: "old" });
  await started(tracker);
  const out = await inspection.inspect("worker");
  assert.ok(out.ok);
  assert.deepEqual(out.value.usage, usage);
  assert.deepEqual(out.value.treeUsage, {
    input: 2,
    output: 4,
    cacheRead: 6,
    cacheWrite: 8,
    cost: 1,
  });
  const old = await inspection.inspect("old");
  assert.ok(old.ok);
  assert.equal(old.value.usage, undefined);
  assert.equal(old.value.treeUsage, undefined);
});

test("inspect: the screen is cut to inspect.maxBytes from the bottom and flagged", async (t) => {
  const { w, tracker, inspection } = setup(t, { inspect: { maxBytes: 1024, lines: 1000 } });
  const a = await launchAgent(w);
  w.hc.setReadText(a.term!.address, `${"é".repeat(1500)}END`);
  await started(tracker);
  const out = await inspection.inspect("worker");
  assert.ok(out.ok);
  assert.equal(out.value.truncated, true);
  assert.ok(new TextEncoder().encode(out.value.screen).length <= 1024);
  assert.ok(out.value.screen.endsWith("END"));
  assert.doesNotMatch(out.value.screen, /�/, "cut on a character boundary");
});

test("inspect: a partial hc read is reported as incomplete, not as the whole screen", async (t) => {
  const { w, tracker, inspection } = setup(t);
  const a = await launchAgent(w);
  w.hc.setReadText(a.term!.address, "partial", { complete: false, why: "scrollback pruned" });
  await started(tracker);
  const out = await inspection.inspect("worker");
  assert.ok(out.ok);
  assert.equal(out.value.complete, false);
  assert.equal(out.value.truncated, true);
});

test("inspect: unknown label, no terminal, and a removed terminal each say cause and action", async (t) => {
  const { w, tracker, inspection } = setup(t);
  await launchAgent(w, { label: "noterm", withTerminal: false, lifecycle: "starting" });
  const gone = await launchAgent(w, { label: "gone" });
  await started(tracker);
  await w.hc.kill(gone.term!.address);
  await w.hc.rm(gone.term!.address);
  await settle();
  const readsBefore = w.hc.callsTo("terminal.read").length;
  const unknown = failure(await inspection.inspect("nobody"));
  assert.equal(unknown.code, "not_found");
  assert.match(unknown.action, /list_agents/);
  const noTerminal = failure(await inspection.inspect("noterm"));
  assert.equal(noTerminal.code, "not_live");
  assert.match(noTerminal.message, /no terminal recorded/);
  const removed = failure(await inspection.inspect("gone"));
  assert.equal(removed.code, "not_live");
  assert.match(removed.action, /read_agent_transcript.*resume_agent/);
  w.store.writeState(gone.mailbox, {
    ...w.store.readState(gone.mailbox)!,
    childHarness: "claude",
  });
  const claude = failure(await inspection.inspect("gone"));
  assert.match(claude.action, /read_evidence.*cannot be resumed/);
  assert.doesNotMatch(claude.action, /resume_agent|read_agent_transcript/);
  assert.equal(w.hc.callsTo("terminal.read").length, readsBefore, "inspect read nothing");
});

test("inspect (FM-18): a terminal now carrying another run's label is not read", async (t) => {
  const { w, tracker, inspection } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  await w.hc.label(a.term!.address, { "pelegate.run": w.ids.uuid() });
  const error = failure(await inspection.inspect("worker"));
  assert.equal(error.code, "not_live");
  assert.match(error.message, /not this agent's run/);
  assert.equal(w.hc.callsTo("terminal.read").length, 0);
});

test("inspect (R17): another core's terminal is not read", async (t) => {
  const { w, tracker, inspection } = setup(t, undefined, {});
  await launchAgent(w, { coreId: "core-1" });
  await started(tracker);
  const error = failure(await inspection.inspect("worker"));
  assert.equal(error.code, "hc_unavailable");
  assert.match(error.message, /core-1/);
  assert.match(error.action, /Reconnect to the original core/);
  assert.equal(w.hc.callsTo("terminal.read").length, 0);
});

test("inspect: hc failing maps to hc_unavailable with the action; an abort maps to aborted", async (t) => {
  const { w, tracker, inspection } = setup(t);
  await launchAgent(w);
  await started(tracker);
  w.hc.failOnce("terminal.read", { kind: "timeout", message: "hc did not answer" });
  const error = failure(await inspection.inspect("worker"));
  assert.equal(error.code, "hc_unavailable");
  assert.match(error.message, /timeout/);
  assert.match(error.action, /hc server start/);
  const abort = new AbortController();
  abort.abort();
  assert.equal(failure(await inspection.inspect("worker", abort.signal)).code, "aborted");
});

test("inspect: a finished terminal can still be read while hc retains it", async (t) => {
  const { w, tracker, inspection } = setup(t);
  const a = await launchAgent(w);
  w.hc.setReadText(a.term!.address, "last output");
  await started(tracker);
  w.hc.exit(a.term!.address);
  await settle();
  const out = await inspection.inspect("worker");
  assert.ok(out.ok);
  assert.equal(out.value.screen, "last output");
  assert.equal(out.value.foreground, undefined);
});

// -- read_agent_transcript ---------------------------------------------------------------------

test("transcript: projects persisted entries without any terminal read", async (t) => {
  const { w, sessions, tracker, inspection } = setup(t);
  await launchAgent(w, { state: { piSessionFile: "/s/w.jsonl" } });
  sessions.add("/s/w.jsonl");
  sessions.transcripts.set("/s/w.jsonl", {
    session: sessions.files.get("/s/w.jsonl")!,
    entries: [{ role: "assistant", text: "hello" }],
    truncated: true,
  });
  await started(tracker);
  const out = await inspection.transcript("worker");
  assert.ok(out.ok);
  assert.deepEqual(out.value, {
    label: "worker",
    sessionFile: "/s/w.jsonl",
    entries: [{ role: "assistant", text: "hello" }],
    truncated: true,
  });
  assert.equal(w.hc.callsTo("terminal.read").length, 0);
});

test("transcript: falls back to the session id, and reports a missing or unreadable session", async (t) => {
  const { w, sessions, inspection } = setup(t);
  await launchAgent(w, { label: "byid" });
  await launchAgent(w, { label: "nofile", state: { piSessionFile: "/s/missing.jsonl" } });
  sessions.add("/s/byid.jsonl", { sessionId: "child-byid" });
  sessions.transcripts.set("/s/byid.jsonl", {
    session: sessions.files.get("/s/byid.jsonl")!,
    entries: [],
    truncated: false,
  });
  const byId = await inspection.transcript("byid");
  assert.ok(byId.ok);
  assert.equal(byId.value.sessionFile, "/s/byid.jsonl");
  const missing = failure(await inspection.transcript("nofile"));
  assert.equal(missing.code, "not_found");
  assert.match(missing.message, /\/s\/missing\.jsonl/);
  assert.equal(failure(await inspection.transcript("nobody")).code, "not_found");
  sessions.failWith = new Error("EACCES: permission denied");
  const broken = failure(await inspection.transcript("byid"));
  assert.equal(broken.code, "io");
  assert.match(broken.message, /EACCES/);
  assert.match(broken.action, /intact and readable/);
});

test("transcript: a Claude Code agent is said to be one, not told to wait", async (t) => {
  const { w, inspection } = setup(t);
  await launchAgent(w, { label: "cc", state: { childHarness: "claude" } });
  const old = await launchAgent(w, { label: "old" }); // 0.5.0 stored no harness
  // Negative control: with none of Claude Code's files it is a pi agent not yet started.
  assert.match(failure(await inspection.transcript("old")).action, /Wait until/);
  writeFileSync(join(old.mailbox, "claude-tools-listed"), "");
  for (const label of ["cc", "old"]) {
    const refused = failure(await inspection.transcript(label));
    assert.equal(refused.code, "not_found");
    assert.match(refused.message, /runs on Claude Code.*does not read/, label);
    assert.match(refused.action, /read_evidence/);
    assert.doesNotMatch(refused.action, /Wait/);
  }
});

// -- read_evidence -----------------------------------------------------------------------------

test("readEvidence: an evidence id pages with offset, limit and byteOffset", async (t) => {
  const { w, inspection, evidence } = setup(t);
  const item = await evidence.putText("notes.txt", "one\ntwo\nthree\nfour\n");
  await attach(w, item);
  const first = await inspection.readEvidence({ ref: item.id, limit: 2 });
  assert.ok(first.ok);
  assert.equal(first.value.text, "one\ntwo\n");
  assert.equal(first.value.truncated, true);
  const next = await inspection.readEvidence({
    ref: item.id,
    byteOffset: first.value.nextByteOffset,
  });
  assert.ok(next.ok);
  assert.equal(next.value.text, "three\nfour\n");
  assert.equal(next.value.firstLine, 3);
});

test("readEvidence: result:<label>#<n> reads the stored result text", async (t) => {
  const { w, inspection } = setup(t);
  const a = await launchAgent(w);
  const stored = await w.store.append(a.mailbox, "result", {
    version: 1,
    id: w.ids.uuid(),
    runId: a.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label: "worker",
    createdAt: w.clock.now(),
    kind: "result",
    requestId: a.requestId!,
    piSessionId: "child-worker",
    outcome: "completed",
    text: "the answer",
    completedAt: w.clock.now(),
  });
  const out = await inspection.readEvidence({ ref: `result:worker#${stored.seq}` });
  assert.ok(out.ok);
  assert.equal(out.value.text, "the answer");
  const missing = failure(
    await inspection.readEvidence({ ref: `result:worker#${stored.seq + 1}` }),
  );
  assert.equal(missing.code, "not_found");
});

test("readEvidence: each failure class names cause and action", async (t) => {
  const { w, inspection, evidence } = setup(t);
  const item = await evidence.putText("n.txt", "a\nb\n");
  await attach(w, item);
  const empty = failure(await inspection.readEvidence({ ref: "  " }));
  assert.equal(empty.code, "invalid_request");
  assert.match(empty.action, /result:<label>#<n>/);
  const unknown = failure(
    await inspection.readEvidence({ ref: "00000000-0000-4000-8000-0000000000ff" }),
  );
  assert.equal(unknown.code, "not_found");
  assert.match(unknown.action, /evidence id from an attachment/);
  const badLimit = failure(await inspection.readEvidence({ ref: item.id, limit: 0 }));
  assert.equal(badLimit.code, "invalid_request");
  const badOffset = failure(await inspection.readEvidence({ ref: item.id, offset: 99 }));
  assert.equal(badOffset.code, "invalid_request");
  const abort = new AbortController();
  abort.abort();
  assert.equal(
    failure(await inspection.readEvidence({ ref: item.id }, abort.signal)).code,
    "aborted",
  );
});

test("readEvidence: a snapshot removed by the evidence cap names evidence.totalMaxBytes and the action", async (t) => {
  const { w, inspection, evidence } = setup(t);
  const item = await evidence.putText("big.txt", "payload");
  await attach(w, item);
  assert.ok((await inspection.readEvidence({ ref: item.id })).ok);
  const trimmed = await evidence.trim(0, {
    protected: new Set(),
    settledAt: new Map(),
    keepNewerThan: Infinity, // nothing counts as in flight
  });
  assert.deepEqual(trimmed.removed, [item.id]);
  const out = failure(await inspection.readEvidence({ ref: item.id }));
  assert.equal(out.code, "not_found");
  assert.match(out.message, /evidence\.totalMaxBytes/);
  assert.match(out.action, /attach the file again.*raise evidence\.totalMaxBytes/);
  // Negative control: a never-attached id keeps the scope message and does not blame the cap.
  const stray = failure(
    await inspection.readEvidence({ ref: "00000000-0000-4000-8000-0000000000ff" }),
  );
  assert.doesNotMatch(stray.message, /totalMaxBytes/);
});

test("inspection: every operation is traced (FM-69)", async (t) => {
  const { w, tracker, inspection } = setup(t);
  await launchAgent(w);
  await started(tracker);
  await inspection.listAgents();
  await inspection.inspect("worker");
  await inspection.transcript("worker");
  await inspection.readEvidence({ ref: "x" });
  const ops = w.trace.spans.map((s) => s.op).filter((op) => op.startsWith("inspection."));
  assert.deepEqual(ops, [
    "inspection.listAgents",
    "inspection.inspect",
    "inspection.transcript",
    "inspection.readEvidence",
  ]);
});

test("readEvidence: evidence no mailbox of this owner names is not readable, even if it exists", async (t) => {
  const { w, inspection, evidence } = setup(t);
  const stray = await evidence.putText("stray.txt", "not yours");
  const theirs = await evidence.putText("theirs.txt", "another session's");
  await attach(w, theirs, { label: "theirs", ownerSessionId: "previous-session" });
  for (const item of [stray, theirs]) {
    const out = failure(await inspection.readEvidence({ ref: item.id }));
    assert.equal(out.code, "not_found");
    assert.match(out.message, /among the attachments of this session's agents/);
  }
  assert.ok(await evidence.get(stray.id), "it does exist: only the scope refuses it");
  const mine = await evidence.putText("mine.txt", "yours");
  await attach(w, mine);
  assert.ok((await inspection.readEvidence({ ref: mine.id })).ok);
});

// -- approval (#235) -------------------------------------------------------------------------------

test("approval: a held call is on the listing row, and inspect shows its full args and the grants", async (t) => {
  const { w, tracker, inspection } = setup(t);
  const a = await launchAgent(w);
  const id = w.ids.uuid();
  const args = { command: "make deploy", env: { TARGET: "prod" } };
  await w.store.append(a.mailbox, "approvalRequest", {
    version: 1,
    id,
    runId: a.runId,
    ownerSessionId: a.state.ownerSessionId,
    scopeId: a.state.scopeId,
    label: a.label,
    createdAt: w.clock.now(),
    kind: "approvalRequest",
    requestId: a.requestId!,
    toolName: "bash",
    args,
    expiresAt: w.clock.now() + 60_000,
  });
  w.store.writeState(a.mailbox, {
    ...w.store.readState(a.mailbox)!,
    pendingApproval: { id, tool: "bash", expiresAt: w.clock.now() + 60_000 },
    approvalGrants: ["write"],
  });
  w.hc.setReadText(a.term!.address, "screen");
  await started(tracker);
  const listed = await inspection.listAgents();
  assert.ok(listed.ok);
  assert.deepEqual(listed.value.agents[0]?.pendingApproval, {
    id,
    tool: "bash",
    expiresAt: w.clock.now() + 60_000,
  });
  const out = await inspection.inspect("worker");
  assert.ok(out.ok);
  assert.deepEqual(out.value.approval, {
    id,
    tool: "bash",
    expiresAt: w.clock.now() + 60_000,
    args,
  });
  assert.deepEqual(out.value.approvalGrants, ["write"]);
});

test("approval: with nothing held, neither the row nor inspect mention approval (feature off)", async (t) => {
  const { w, tracker, inspection } = setup(t);
  await launchAgent(w);
  await started(tracker);
  const listed = await inspection.listAgents();
  assert.ok(listed.ok);
  assert.equal("pendingApproval" in listed.value.agents[0]!, false);
  const out = await inspection.inspect("worker");
  assert.ok(out.ok);
  assert.equal("approval" in out.value, false);
  assert.equal("approvalGrants" in out.value, false);
});

test("inspect: the harness is the stored one, pi when the record has none", async (t) => {
  const { w, tracker, inspection } = setup(t);
  await launchAgent(w);
  await launchAgent(w, { label: "cc", state: { childHarness: "claude" } });
  await started(tracker);
  for (const [label, harness] of [
    ["worker", "pi"],
    ["cc", "claude"],
  ] as const) {
    const out = await inspection.inspect(label);
    assert.ok(out.ok);
    assert.equal(out.value.harness, harness);
  }
});

test("listAgents: a neutral definition carries the default harness and those it runs on", async (t) => {
  const { inspection } = setup(
    t,
    { delegation: { defaultHarness: "claude" } },
    { definitions: [{ ...definition("n", { harness: "any" }), runsOn: ["pi"] }] },
  );
  const out = await inspection.listAgents();
  assert.ok(out.ok);
  assert.deepEqual(out.value.definitions, [
    {
      name: "n",
      origin: "global",
      enabled: true,
      harness: "any",
      defaultHarness: "claude",
      runsOn: ["pi"],
    },
  ]);
});

test("inspect: a Claude Code agent, one that 0.5.0 started too, is called claude and sent to read_evidence", async (t) => {
  const { w, tracker, inspection } = setup(t);
  await launchAgent(w, {
    label: "noterm",
    withTerminal: false,
    lifecycle: "starting",
    state: { childHarness: "claude" },
  });
  const old = await launchAgent(w, { label: "old" });
  // 0.5.0 recorded no childHarness: its Claude children are known by their mailbox files.
  writeFileSync(join(old.mailbox, "claude-turn.json"), "{}");
  await started(tracker);
  const noTerminal = failure(await inspection.inspect("noterm"));
  assert.match(noTerminal.action, /read_evidence/);
  assert.doesNotMatch(noTerminal.action, /read_agent_transcript/);
  const live = await inspection.inspect("old");
  assert.ok(live.ok);
  assert.equal(live.value.harness, "claude");
});
