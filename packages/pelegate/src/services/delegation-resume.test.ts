import assert from "node:assert/strict";
import type { DefinitionCatalog } from "../ports/definitions.ts";
import { test } from "node:test";
import { childIdentity, ownerIdentity } from "../../test/support/service-harness.ts";
import {
  definition,
  expectFailure,
  expectOk,
  newWorld,
  OWNER_SESSION_ID,
  PI_PATH,
  SCOPE_ID,
  settingsWith,
  WORK_DIR,
  type DelegationWorld,
} from "../../test/support/delegation-world.ts";
import type { DelegateResult } from "../ports/services.ts";
import { FakeSessions, settle } from "../../test/support/status-world.ts";
import { StatusTrackerService } from "./status-tracker.ts";

/** Launches an agent through delegate, lets it finish with one result, and ends its terminal. */
async function settledAgent(
  world: DelegationWorld,
  label: string,
  patch: { cwd?: string; open?: boolean } = {},
) {
  const out = expectOk(await world.svc.delegate({ definition: "scout", task: "first job", label }));
  const mailbox = world.w.store.locate(SCOPE_ID, label);
  const file = `/agent/sessions/work/1_${out.sessionId}.jsonl`;
  const info = world.sessions.add({
    sessionId: out.sessionId,
    path: file,
    ...(patch.cwd ? { cwd: patch.cwd } : {}),
  });
  const settled = {
    ...world.w.store.readState(mailbox)!,
    lifecycle: "settled" as const,
    piSessionFile: file,
    completedRequestId: out.requestId,
  };
  if (patch.open) delete settled.activeRequestId;
  world.w.store.writeState(mailbox, settled);
  const resultId = world.w.ids.uuid();
  await world.w.store.append(mailbox, "result", {
    version: 1,
    kind: "result",
    id: resultId,
    runId: out.runId,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label,
    createdAt: 1,
    requestId: out.requestId,
    piSessionId: out.sessionId,
    outcome: "completed",
    text: "done",
    completedAt: 1,
  });
  if (patch.open) {
    // Finished and consumed, but inside closeOnResultDelayMs: the terminal is still open.
    await world.w.store.markProcessed(mailbox, "owner", resultId);
  } else world.w.hc.exit(out.terminalId);
  return { out, mailbox, info };
}

const resume = (
  world: DelegationWorld,
  session: string,
  patch: Record<string, unknown> = {},
  signal?: AbortSignal,
) => world.svc.resume({ session, task: "second job", ...patch }, signal);

test("resume by result ref continues the session file in its recorded cwd under the same label", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  world.w.settings.delegation.stopGraceMs = 1234;
  const out = expectOk(await resume(world, "result:worker#1"));
  assert.equal(out.label, "worker");
  assert.equal(out.sessionId, first.out.sessionId);
  assert.notEqual(out.runId, first.out.runId);
  const run = world.runs[1]!;
  assert.equal(run.argv[run.argv.indexOf("--session") + 1], first.info.path);
  assert.ok(!run.argv.includes("--session-id"));
  assert.ok(
    !run.argv.includes("--model"),
    "a resumed session keeps its own model (no owner model)",
  );
  assert.equal(run.cwd, WORK_DIR);
  assert.equal(run.env.PELEGATE_RUN_ID, out.runId);
  // FM-46: the bootstrap is rebuilt from the owner's current settings and the current definition.
  const bootstrap = world.w.store.readBootstrap(first.mailbox)!;
  assert.equal(bootstrap.runId, out.runId);
  assert.equal(bootstrap.childSessionId, undefined);
  assert.equal(
    (bootstrap.settings as { delegation: { stopGraceMs: number } }).delegation.stopGraceMs,
    1234,
  );
  const state = world.w.store.readState(first.mailbox)!;
  assert.equal(state.lifecycle, "starting");
  assert.equal(state.piSessionFile, first.info.path);
  assert.equal(state.coreId, "core-1");
  // The earlier result and request stay; the new request continues the sequence.
  const requests = world.w.store.list(first.mailbox, ["request"]);
  assert.deepEqual(
    requests.map((r) => r.seq),
    [1, 2],
  );
  assert.match(requests[1]!.record.text, /second job/);
  assert.equal(world.w.store.list(first.mailbox, ["result"]).length, 1);
});

test("resume keeps an outcome that is still owed to the owner (#479)", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  const owedOutcome = {
    id: world.w.ids.uuid(),
    requestId: first.out.requestId,
    text: "the late answer",
  };
  world.w.store.writeState(first.mailbox, {
    ...world.w.store.readState(first.mailbox)!,
    owedOutcome,
  });
  expectOk(await resume(world, "result:worker#1"));
  assert.deepEqual(world.w.store.readState(first.mailbox)!.owedOutcome, owedOutcome);
});

test("resume relaunches with the model and thinking the agent ran with, without the override gate", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  world.w.store.writeState(first.mailbox, {
    ...world.w.store.readState(first.mailbox)!,
    modelSource: "override" as const,
    model: "other/model",
    thinking: "high",
  });
  expectOk(await resume(world, "result:worker#1"));
  const argv = world.runs[1]!.argv;
  assert.equal(argv[argv.lastIndexOf("--model") + 1], "other/model");
  assert.equal(world.catalog.plans[1]!.options.thinking, "high");
  assert.ok(!argv.includes("owner/model"), "the owner's own model is still not injected");
  // The stored choice is not a new request: the plan carries no model option (gate is off here).
  assert.equal(world.catalog.plans[1]!.options.model, undefined);
});

test("a stored thinking level that is not valid, or a blank stored model, is ignored with a warning and does not block the resume", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  world.w.store.writeState(first.mailbox, {
    ...world.w.store.readState(first.mailbox)!,
    modelSource: "override" as const,
    model: "  ",
    thinking: "turbo",
  });
  const out = expectOk(await resume(world, "result:worker#1"));
  assert.equal(out.warnings.filter((w) => /"turbo".*not valid/.test(w)).length, 1);
  assert.equal(out.warnings.filter((w) => /blank/.test(w)).length, 1);
  assert.equal(world.catalog.plans.at(-1)!.options.thinking, undefined);
  assert.ok(!world.runs[1]!.argv.includes("--model"));
});

test("resume keeps a stored model that the gate would now refuse, since a resume is not a new choice", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      delegation: { allowAgentModelOverrides: true, allowedAgentModels: ["x/y"] },
    }),
  });
  world.catalog.allowedModels = ["x/y"];
  const first = await settledAgent(world, "worker");
  world.w.store.writeState(first.mailbox, {
    ...world.w.store.readState(first.mailbox)!,
    modelSource: "override" as const,
    model: "other/model",
  });
  const out = expectOk(await resume(world, "result:worker#1"));
  assert.deepEqual(out.warnings, []);
  const argv = world.runs[1]!.argv;
  assert.equal(argv[argv.lastIndexOf("--model") + 1], "other/model");
  // Negative control: a requested model outside the list is still refused by the same fake.
  expectFailure(
    await world.svc.delegate({ definition: "scout", task: "t", model: "other/model" }),
    "not_allowed",
  );
});

test("a resumed agent reports the source stored with its run: an override stays an override", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  world.w.store.writeState(first.mailbox, {
    ...world.w.store.readState(first.mailbox)!,
    modelSource: "override" as const,
    model: "other/model",
  });
  const out = expectOk(await resume(world, "result:worker#1"));
  assert.equal(out.model, "other/model");
  assert.equal(out.modelSource, "override");
  assert.equal(world.w.store.readState(first.mailbox)!.modelSource, "override");
});

test("a resumed agent whose run was not an override never reports one, and its model is not pinned", async (t) => {
  // Definition without a model: the child reported the owner's model as provider/id.
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  assert.equal(world.w.store.readState(first.mailbox)!.modelSource, "owner");
  world.w.store.writeState(first.mailbox, {
    ...world.w.store.readState(first.mailbox)!,
    model: "prov/owner-model",
  });
  const owner = expectOk(await resume(world, "result:worker#1"));
  assert.equal(owner.modelSource, "owner");
  assert.equal(owner.model, "prov/owner-model");
  assert.ok(!world.runs[1]!.argv.includes("--model"), "pi restores the session's model itself");
});

test("a bare definition model with a provider/id model reported by the child is a definition source, not an override", async (t) => {
  const world = await newWorld(t);
  world.catalog.defs.set("pinned", definition("pinned", { model: "sonnet" }));
  world.catalog.planArgs = ["--model", "sonnet"];
  const out = expectOk(
    await world.svc.delegate({ definition: "pinned", task: "first job", label: "worker" }),
  );
  assert.equal(out.modelSource, "definition");
  const mailbox = world.w.store.locate(SCOPE_ID, "worker");
  const file = `/agent/sessions/work/1_${out.sessionId}.jsonl`;
  world.sessions.add({ sessionId: out.sessionId, path: file });
  world.w.store.writeState(mailbox, {
    ...world.w.store.readState(mailbox)!,
    lifecycle: "settled" as const,
    piSessionFile: file,
    model: "anthropic/claude-sonnet-4",
  });
  world.w.hc.exit(out.terminalId);
  const resumed = expectOk(await resume(world, file));
  assert.equal(resumed.modelSource, "definition");
  assert.equal(resumed.model, "sonnet");
});

test("a run record without a stored source is labelled by the definition and never as an override", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  const { modelSource: _dropped, ...old } = world.w.store.readState(first.mailbox)!;
  world.w.store.writeState(first.mailbox, { ...old, model: "prov/model" });
  const out = expectOk(await resume(world, "result:worker#1"));
  assert.equal(out.modelSource, "host default");
  assert.ok(!world.runs[1]!.argv.includes("--model"));
});

test("resume adds no model or thinking when the agent reported none", async (t) => {
  const world = await newWorld(t);
  await settledAgent(world, "worker");
  expectOk(await resume(world, "result:worker#1"));
  assert.ok(!world.runs[1]!.argv.includes("--model"));
  assert.equal(world.catalog.plans[1]!.options.thinking, undefined);
});

test("resume keeps the session's last published usage until the child publishes again", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  const usage = { input: 8, output: 769, cacheRead: 0, cacheWrite: 0, cost: 0.157 };
  world.w.store.writeState(first.mailbox, { ...world.w.store.readState(first.mailbox)!, usage });
  expectOk(await resume(world, "result:worker#1"));
  const state = world.w.store.readState(first.mailbox)!;
  assert.equal(state.lifecycle, "starting");
  assert.deepEqual(state.usage, usage);
});

test("a fresh agent on a reused label starts with no usage", async (t) => {
  const world = await newWorld(t);
  const out = expectOk(await world.svc.delegate({ definition: "scout", task: "job", label: "w" }));
  const state = world.w.store.readState(world.w.store.locate(SCOPE_ID, "w"))!;
  assert.equal(state.piSessionId, out.sessionId);
  assert.equal(state.usage, undefined);
});

test("resume accepts an exact session path and a UUID, and rejects anything else", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  expectOk(await resume(world, first.info.path));
  world.w.hc.exit(
    world.runs[1]!.env.PELEGATE_RUN_ID
      ? (await world.pelegateTerminals()).find((x) => x.state === "live")!.address
      : "",
  );
  world.w.store.writeState(first.mailbox, {
    ...world.w.store.readState(first.mailbox)!,
    lifecycle: "settled",
  });
  expectOk(await resume(world, first.out.sessionId));
  expectFailure(await resume(world, "worker"), "invalid_request");
  expectFailure(await resume(world, "~/sessions/x"), "invalid_request");
});

test("resume of an unknown session or one whose file is gone is not_found with an action (FM-56)", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  world.sessions.byId.delete(first.out.sessionId);
  const err = expectFailure(await resume(world, "result:worker#1"), "not_found");
  assert.match(err.message, /missing or unreadable/);
  expectFailure(await resume(world, "result:worker#9"), "not_found");
  expectFailure(await resume(world, "result:nobody#1"), "not_found");
  expectFailure(await resume(world, "00000000-0000-4000-8000-0000000000ff"), "not_found");
  assert.equal(world.runs.length, 1, "nothing was launched");
});

test("resume refuses a recorded cwd that no longer exists (FM-56)", async (t) => {
  const world = await newWorld(t);
  world.dirs.add("/gone-later");
  await settledAgent(world, "worker", { cwd: "/gone-later" });
  world.dirs.delete("/gone-later");
  const err = expectFailure(await resume(world, "result:worker#1"), "not_found");
  assert.match(err.message, /\/gone-later/);
  assert.match(err.action, /original directory/);
});

test("retired sessions are refused when contextRetirement is on, allowed when it is off", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  world.sessions.byId.get(first.out.sessionId)!.retired = true;
  const err = expectFailure(await resume(world, "result:worker#1"), "retired");
  assert.match(err.action, /delegate_agent/);
  assert.equal(world.runs.length, 1);
  world.w.settings.delegation.contextRetirement = false;
  expectOk(await resume(world, "result:worker#1"));
});

test("FM-42: resuming a live child returns its state as an error, with an action, and launches nothing", async (t) => {
  const world = await newWorld(t);
  const out = expectOk(
    await world.svc.delegate({ definition: "scout", task: "job", label: "live" }),
  );
  world.sessions.add({ sessionId: out.sessionId });
  const mailbox = world.w.store.locate(SCOPE_ID, "live");
  world.w.store.writeState(mailbox, { ...world.w.store.readState(mailbox)!, lifecycle: "running" });
  const err = expectFailure(await resume(world, out.sessionId), "label_taken");
  assert.match(err.message, /still running this session \(running, terminal t2\)/);
  assert.match(err.action, /steer_agent/);
  assert.equal(err.detail?.terminalId, "t2");
  assert.equal(world.runs.length, 1);
});

test("R11: a state another owner process just wrote (claim already released) is not overwritten", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  // Another process resumed it between our checks: live state, its terminal not listed yet.
  const live = { ...world.w.store.readState(first.mailbox)!, lifecycle: "starting" as const };
  world.w.store.writeState(first.mailbox, live);
  const requests = world.w.store.list(first.mailbox, ["request"]).length;
  const runs = world.runs.length;
  const err = expectFailure(await resume(world, "result:worker#1"), "label_taken");
  assert.match(err.action, /steer_agent/);
  assert.deepEqual(world.w.store.readState(first.mailbox), live, "state untouched");
  assert.equal(world.w.store.list(first.mailbox, ["request"]).length, requests);
  assert.equal(world.runs.length, runs, "nothing launched");
});

test("R11: another label's live terminal on the same session blocks the resume", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  await world.seed({ label: "sibling", sessionId: first.out.sessionId, owner: "someone-else" });
  const err = expectFailure(await resume(world, "result:worker#1"), "label_taken");
  assert.match(err.message, /sibling/);
});

test("R11: another owner's live agent on the same session file blocks the resume, whatever its session id", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  await world.seed({ label: "sibling", sessionFile: first.info.path, owner: "someone-else" });
  const err = expectFailure(await resume(world, "result:worker#1"), "label_taken");
  assert.match(err.message, /sibling/);
  assert.equal(world.runs.length, 1, "nothing launched");
});

test("R11: a mailbox held by a live claim is refused", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  const release = world.w.store.claim(first.mailbox);
  t.after(release);
  expectFailure(await resume(world, "result:worker#1"), "label_taken");
  assert.equal(world.runs.length, 1);
});

test("R19(c): resume runs the same depth and capacity checks as delegate", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { maxConcurrentChildren: 1 } }),
  });
  const first = await settledAgent(world, "worker");
  await world.seed({ label: "other", lifecycle: "running" });
  expectFailure(await resume(world, "result:worker#1"), "capacity");
  world.w.settings.delegation.maxConcurrentChildren = 8;
  world.w.settings.delegation.maxScopeAgents = 1;
  expectFailure(await resume(world, "result:worker#1"), "capacity");
  world.w.settings.delegation.maxScopeAgents = 24;
  const deep = await newWorld(t, { identity: ownerIdentity({ depth: 4 }) });
  expectFailure(await resume(deep, first.out.sessionId), "depth_exceeded");
});

test("a child may resume its agent only while it may start that agent's definition", async (t) => {
  const identity = childIdentity(
    { sessionId: OWNER_SESSION_ID },
    { definition: "lead", allowedDefinitions: ["scout"] },
  );
  const world = await newWorld(t, { identity, ownerTerminal: false });
  const first = await settledAgent(world, "worker", { open: true });
  const before = world.w.store.readState(first.mailbox);
  for (const allowed of [["writer"], []]) {
    identity.child!.allowedDefinitions = allowed;
    for (const ref of ["result:worker#1", first.out.sessionId, first.info.path]) {
      let outcome: Awaited<ReturnType<typeof resume>> | undefined;
      void resume(world, ref).then((o) => (outcome = o));
      for (let i = 0; i < 200 && !outcome; i++) await world.w.clock.advanceAsync(10);
      const err = expectFailure(outcome!, "not_allowed");
      assert.ok(err.message.includes(`may only start: ${allowed[0] ?? "(nothing)"};`), err.message);
      assert.match(err.message, /"worker" runs "scout"/);
      const instead = allowed.length
        ? "Do the work directly, or give it with the earlier result in `files` to a definition you may start."
        : "Do the work directly.";
      assert.equal(
        err.action,
        `${instead} To allow it, the user must add "scout" to the agents list of "lead"${allowed.length ? "" : " and leave it delegate_agent (excludeTools, noTools and tools: [] can take it away)"}, and your owner must then resume you with resume_agent.`,
      );
      assert.deepEqual(err.detail, { label: "worker", definition: "scout", allowed });
    }
  }
  assert.equal(world.runs.length, 1, "nothing was launched");
  assert.deepEqual(world.w.store.readState(first.mailbox), before);
  assert.equal((await world.w.hc.get(first.out.terminalId))?.state, "live", "nor closed");

  world.w.hc.exit(first.out.terminalId);
  identity.child!.allowedDefinitions = ["writer", "scout"];
  expectOk(await resume(world, "result:worker#1"));
  assert.equal(world.runs.length, 2);
});

test("a session started by another owner session cannot be resumed (R13)", async (t) => {
  const world = await newWorld(t);
  await world.seed({
    label: "theirs",
    owner: "other-owner",
    sessionId: "00000000-0000-4000-8000-0000000000bb",
    terminal: "none",
    lifecycle: "settled",
  });
  world.sessions.add({ sessionId: "00000000-0000-4000-8000-0000000000bb" });
  const err = expectFailure(
    await resume(world, "00000000-0000-4000-8000-0000000000bb"),
    "not_found",
  );
  assert.match(err.message, /another session/);
  expectFailure(await resume(world, "result:theirs#1"), "not_found");
});

test("a session with no retained mailbox cannot be resumed: its definition is unknown", async (t) => {
  const world = await newWorld(t);
  world.sessions.add({ sessionId: "00000000-0000-4000-8000-0000000000aa" });
  const err = expectFailure(
    await resume(world, "00000000-0000-4000-8000-0000000000aa"),
    "not_found",
  );
  assert.match(err.message, /definition is unknown/);
});

test("resume fails when the definition is gone or disabled (and leaves the mailbox as it was)", async (t) => {
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker");
  world.catalog.defs.set("scout", definition("scout", { enabled: false }));
  expectFailure(await resume(world, "result:worker#1"), "not_found");
  assert.equal(world.w.store.readState(first.mailbox)?.lifecycle, "settled");
});

test("resume of a name the catalog refuses for that directory launches nothing", async (t) => {
  const world = await newWorld(t);
  await settledAgent(world, "worker");
  const launched = world.runs.length;
  (world.catalog as DefinitionCatalog).refusal = async () => ({
    cause: "the project restricts it",
    action: "do it yourself",
  });
  const out = expectFailure(await resume(world, "result:worker#1"), "not_allowed");
  assert.equal(out.message, "the project restricts it");
  assert.equal(world.runs.length, launched);
});

test("a failed resume restores the previous state and bootstrap and deletes its request", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 1000 } }),
  });
  const first = await settledAgent(world, "worker");
  const before = {
    state: world.w.store.readState(first.mailbox),
    bootstrap: world.w.store.readBootstrap(first.mailbox),
  };
  world.child = "silent";
  const pending = resume(world, "result:worker#1");
  await world.w.clock.advanceAsync(2000);
  expectFailure(await pending, "startup_timeout");
  assert.deepEqual(world.w.store.readState(first.mailbox), before.state);
  assert.deepEqual(world.w.store.readBootstrap(first.mailbox), before.bootstrap);
  assert.equal(
    world.w.store.list(first.mailbox, ["request"]).length,
    1,
    "the new request was deleted",
  );
  assert.equal(
    world.w.store.list(first.mailbox, ["result"]).length,
    1,
    "earlier results are untouched",
  );
  assert.equal((await world.pelegateTerminals()).filter((x) => x.state === "live").length, 0);
  world.w.store.claim(first.mailbox)();
  // And it can be resumed again afterwards.
  world.child = "ready";
  expectOk(await resume(world, "result:worker#1"));
});

test("a failed resume also deletes a result written for its rolled-back request", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 1000 } }),
  });
  const first = await settledAgent(world, "worker");
  world.child = "silent";
  world.onRun = async () => {
    // What the status tracker writes when the rollback's kill reports `finished`.
    const request = world.w.store.list(first.mailbox, ["request"]).at(-1)!.record;
    await world.w.store.append(first.mailbox, "result", {
      version: 1,
      kind: "result",
      id: world.w.ids.uuid(),
      runId: request.runId,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: "worker",
      createdAt: world.w.clock.now(),
      requestId: request.id,
      piSessionId: "p",
      outcome: "exited",
      completedAt: world.w.clock.now(),
    });
  };
  const pending = resume(world, "result:worker#1");
  await world.w.clock.advanceAsync(2000);
  expectFailure(await pending, "startup_timeout");
  assert.equal(world.w.store.list(first.mailbox, ["result"]).length, 1, "only the earlier result");
});

test("abort during resume rolls back to the previous mailbox", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 600000 } }),
  });
  const first = await settledAgent(world, "worker");
  const before = world.w.store.readState(first.mailbox);
  world.child = "silent";
  const controller = new AbortController();
  const pending = resume(world, "result:worker#1", {}, controller.signal);
  await world.w.clock.advanceAsync(500);
  controller.abort();
  expectFailure(await pending, "aborted");
  assert.deepEqual(world.w.store.readState(first.mailbox), before);
  assert.equal(world.w.store.list(first.mailbox, ["request"]).length, 1);
});

test("resume is traced and returns a DelegateResult shape", async (t) => {
  const world = await newWorld(t);
  await settledAgent(world, "worker");
  const out: DelegateResult = expectOk(await resume(world, "result:worker#1"));
  assert.equal(out.attachCommand, `hc attach ${out.terminalId}`);
  assert.equal(world.runs[1]!.argv[3], PI_PATH);
  assert.ok(world.w.trace.of("delegation.resume").some((s) => s.outcome === "ok"));
});

test("resume during closeOnResultDelayMs closes the settled terminal first; the pending close then does nothing (review P2)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { closeOnResultDelayMs: 5000, stopGraceMs: 0 } }),
  });
  const first = await settledAgent(world, "worker", { open: true });
  const tracker = new StatusTrackerService({
    ...world.w.deps,
    journal: world.w.journal,
    hc: world.w.hc,
    store: world.w.store,
    sessions: new FakeSessions(),
    notifier: world.w.notifier,
    closeFinished: (label, runId, signal) => world.svc.closeAfterResult(label, runId, signal),
  });
  t.after(() => tracker.stop());
  await tracker.start();
  await settle();
  await world.w.clock.advanceAsync(4000);
  assert.equal(world.w.hc.peek(first.out.terminalId)?.state, "live", "inside the delay");
  const pending = resume(world, "result:worker#1");
  let done = false;
  void pending.finally(() => (done = true));
  for (let i = 0; i < 200 && !done; i++) await world.w.clock.advanceAsync(10);
  const out = expectOk(await pending);
  assert.equal(out.sessionId, first.out.sessionId);
  assert.equal(world.w.hc.peek(first.out.terminalId), undefined, "closed before the relaunch");
  assert.equal(world.w.store.readState(first.mailbox)?.runId, out.runId);
  await tracker.refresh();
  await world.w.clock.advanceAsync(5000);
  await settle();
  assert.equal(world.w.hc.peek(out.terminalId)?.state, "live", "the resumed run is not closed");
  assert.equal(world.w.hc.callsTo("terminal.rm").length, 1, "only the settled run's terminal");
});

test("R11: a settled agent whose old terminal could not be confirmed closed is not resumed", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 0 } }),
  });
  const { hc } = world.w;
  const cases: Array<[label: string, message: RegExp, arrange: (terminal: string) => void]> = [
    ["survivor", /exit unconfirmed/, (terminal) => void hc.unkillable.add(terminal)],
    [
      "unreached",
      /not stopped/,
      () => hc.failOnce("terminal.kill", { kind: "io", message: "socket reset" }),
    ],
  ];
  for (const [label, message, arrange] of cases) {
    const { out } = await settledAgent(world, label, { open: true });
    hc.setProgram(out.terminalId, "stuck"); // the interrupt alone does not end it
    arrange(out.terminalId);
    const launched = world.runs.length;
    const pending = resume(world, `result:${label}#1`);
    await world.w.clock.advanceAsync(1000);
    assert.match(expectFailure(await pending, "label_taken").message, message);
    assert.equal(world.runs.length, launched, "no second terminal on the session");
    assert.equal(hc.peek(out.terminalId)?.state, "live");
  }
});

test("resume of a session whose earlier run is still working is refused (label_taken)", async (t) => {
  // Negative control for the close-first path: only a settled run is closed for a resume.
  const world = await newWorld(t);
  const first = await settledAgent(world, "worker", { open: true });
  const state = world.w.store.readState(first.mailbox)!;
  world.w.store.writeState(first.mailbox, { ...state, lifecycle: "running" });
  expectFailure(await resume(world, "result:worker#1"), "label_taken");
  assert.equal(world.w.hc.peek(first.out.terminalId)?.state, "live");
});
