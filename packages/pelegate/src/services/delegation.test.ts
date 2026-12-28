import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeHcError } from "../../test/support/fake-hc.ts";
import { ownerIdentity, childIdentity } from "../../test/support/service-harness.ts";
import { agentLabels } from "./shared/hc-labels.ts";
import {
  EXTENSION_PATH,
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
import { definition } from "../../test/support/delegation-world.ts";
import { claudeInheritedModel } from "../definitions/claude-launch-args.ts";
import { Delegation } from "./delegation.ts";
import type { HcStatus } from "../ports/hc.ts";

const delegate = (
  world: DelegationWorld,
  patch: Record<string, unknown> = {},
  signal?: AbortSignal,
) => world.svc.delegate({ definition: "scout", task: "Find the bug", ...patch }, signal);

// ---- the happy path and what the launch writes -------------------------------------------------

test("delegate launches with labels at run time, the full contract, and a recorded state", async (t) => {
  const world = await newWorld(t);
  const out = expectOk(await delegate(world, { label: "finder" }));
  assert.equal(out.label, "finder");
  assert.equal(out.terminalId, "t2");
  assert.equal(out.attachCommand, "hc attach t2");
  assert.equal(out.cwd, WORK_DIR);
  assert.deepEqual(out.warnings, []);

  const run = world.runs[0]!;
  assert.deepEqual(
    run.labels,
    agentLabels({
      runId: out.runId,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: "finder",
    }),
  );
  assert.equal(run.cwd, WORK_DIR);
  assert.equal(run.parent, "t1");
  assert.equal(run.outlive_parent, true);
  assert.equal(run.no_notify, true);
  assert.equal(run.env.PELEGATE_CHILD, "1");
  assert.equal(run.env.PELEGATE_DEPTH, "1");
  assert.equal(run.env.PELEGATE_LABEL, "finder");
  assert.equal(run.env.PELEGATE_RUN_ID, out.runId);
  assert.equal(run.env.PI_SUBAGENT_CHILD, "1");
  assert.equal(run.env.PI_PROGRAM_STATUS, "1");
  assert.equal(run.env.PI_CODING_AGENT_DIR, world.w.identity.agentDir);
  assert.equal(run.env.PATH, "/usr/bin");
  assert.equal(run.env.CORE_ONLY_NOT_FORWARDED, undefined);
  // argv: env wrapper, absolute pi path, extension, fresh session id, owner model.
  assert.equal(run.argv[0], "/usr/bin/env");
  assert.equal(run.argv[3], PI_PATH);
  assert.ok(run.argv.includes(EXTENSION_PATH));
  assert.equal(run.argv[run.argv.indexOf("--session-id") + 1], out.sessionId);
  assert.equal(run.argv[run.argv.indexOf("--model") + 1], "owner/model");
  assert.ok(run.argv.includes("--approve"));

  const mailbox = world.w.store.locate(SCOPE_ID, "finder");
  const bootstrap = world.w.store.readBootstrap(mailbox)!;
  assert.equal(bootstrap.pelegateVersion, "0.0.0-test");
  assert.equal(bootstrap.childSessionId, out.sessionId);
  assert.equal(bootstrap.depth, 1);
  assert.equal(bootstrap.definition, "scout");
  const state = world.w.store.readState(mailbox)!;
  assert.equal(state.coreId, "core-1");
  assert.equal(state.lifecycle, "starting");
  assert.equal(state.activeRequestId, out.requestId);
  assert.equal(state.piSessionId, out.sessionId);
  const [request] = world.w.store.list(mailbox, ["request"]);
  assert.equal(request!.record.id, out.requestId);
  assert.match(request!.record.text, /Find the bug/);
  // The claim is released on success: another process could start the mailbox.
  world.w.store.claim(mailbox)();
  assert.equal(world.catalog.disposed, 1);
});

test("the launch result carries the plan's warnings about the definition", async (t) => {
  const world = await newWorld(t);
  assert.deepEqual(expectOk(await delegate(world)).warnings, []);
  world.catalog.planWarnings = ["check the spelling"];
  assert.deepEqual(expectOk(await delegate(world)).warnings, ["check the spelling"]);
});

test("a derived label comes from the definition and skips taken labels", async (t) => {
  const world = await newWorld(t);
  const first = expectOk(await delegate(world));
  const second = expectOk(await delegate(world));
  assert.equal(first.label, "scout");
  assert.equal(second.label, "scout-2");
});

test("the owner model is not added to a resume's plan, and an explicit model override reaches the plan (D1)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { allowAgentModelOverrides: true } }),
  });
  expectOk(await delegate(world, { model: "other/model", thinking: "high" }));
  assert.deepEqual(world.catalog.plans[0]!.options, {
    cwd: WORK_DIR,
    model: "other/model",
    thinking: "high",
  });
  const run = world.runs[0]!;
  assert.equal(run.argv.filter((a) => a === "--model").length, 1);
  assert.ok(run.argv.includes("other/model"));
});

test("the result reports the effective model and its source: override, definition, host default", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { allowAgentModelOverrides: true } }),
  });
  const override = expectOk(await delegate(world, { label: "o", model: "other/model" }));
  assert.equal(override.modelSource, "override");
  assert.equal(override.model, "other/model");
  // A definition model: the plan's argv carries it, and no request model is given.
  world.catalog.defs.set("pinned", definition("pinned", { model: "def/model" }));
  world.catalog.planArgs = ["--model", "def/model"];
  const pinned = expectOk(await delegate(world, { definition: "pinned", label: "d" }));
  assert.equal(pinned.modelSource, "definition");
  assert.equal(pinned.model, "def/model");
  // Neither: the owner's model is injected into the argv, so it is named and labelled owner.
  world.catalog.planArgs = [];
  const owner = expectOk(await delegate(world, { label: "h" }));
  assert.equal(owner.modelSource, "owner");
  assert.equal(owner.model, "owner/model");
  assert.equal(world.w.store.readState(world.w.store.locate(SCOPE_ID, "h"))!.modelSource, "owner");
  // No owner model either: nothing is named at launch, so the host's default applies.
  world.svc = new Delegation({ ...world.deps, ownerModel: () => undefined });
  const host = expectOk(await delegate(world, { label: "x" }));
  assert.equal(host.modelSource, "host default");
  assert.equal(host.model, undefined);
  // Negative control: a definition model is not reported as an override.
  assert.notEqual(pinned.modelSource, "override");
});

test("files are snapshotted, small ones embedded, and the paths are attached to the request", async (t) => {
  const world = await newWorld(t);
  const file = join(world.w.dir, "notes.txt");
  writeFileSync(file, "line one\nline two\n");
  const out = expectOk(await delegate(world, { label: "reader", files: [file, file] }));
  assert.deepEqual(out.warnings, [`${file} was listed twice and attached once.`]);
  const [request] = world.w.store.list(world.w.store.locate(SCOPE_ID, "reader"), ["request"]);
  assert.match(request!.record.text, /line one/);
  assert.equal(request!.record.attachments?.length, 1);
  assert.equal(request!.record.attachments?.[0]?.type, "file");
});

test("a result ref of this owner's agent is attached; one of another owner's is refused (R13)", async (t) => {
  const world = await newWorld(t);
  const mine = await world.seed({ label: "earlier", lifecycle: "settled", terminal: "none" });
  await world.w.store.append(mine.mailbox, "result", {
    version: 1,
    kind: "result",
    id: world.w.ids.uuid(),
    runId: mine.runId,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: "earlier",
    createdAt: 1,
    requestId: world.w.ids.uuid(),
    piSessionId: "session-earlier",
    outcome: "completed",
    text: "the finding",
    completedAt: 1,
  });
  const ok = expectOk(await delegate(world, { label: "next", files: ["result:earlier#1"] }));
  const [request] = world.w.store.list(world.w.store.locate(SCOPE_ID, ok.label), ["request"]);
  assert.match(request!.record.text, /the finding/);
  assert.deepEqual(request!.record.attachments, [
    { type: "result", binding: { ref: "result:earlier#1", canonicalRef: `${SCOPE_ID}/earlier#1` } },
  ]);
  const foreign = await world.seed({ label: "theirs", owner: "other-owner", terminal: "none" });
  await world.w.store.append(foreign.mailbox, "result", {
    version: 1,
    kind: "result",
    id: world.w.ids.uuid(),
    runId: foreign.runId,
    ownerSessionId: "other-owner",
    scopeId: SCOPE_ID,
    label: "theirs",
    createdAt: 1,
    requestId: world.w.ids.uuid(),
    piSessionId: "session-theirs",
    outcome: "completed",
    text: "secret",
    completedAt: 1,
  });
  const refused = expectFailure(
    await delegate(world, { files: ["result:theirs#1"] }),
    "invalid_request",
  );
  assert.match(refused.message, /not a result of an agent this session started/);
});

// ---- failure classes: nothing is left behind and each names cause and action -------------------

test("hc unavailable: names hc's message, writes nothing", async (t) => {
  const world = await newWorld(t);
  world.w.hc.failAlways("hello", { kind: "connect", message: "hc is not running at /run/hc.sock" });
  const err = expectFailure(await delegate(world), "hc_unavailable");
  assert.match(err.message, /hc is not running at \/run\/hc\.sock/);
  assert.match(err.action, /hc server start/);
  await world.assertClean();
  assert.equal(world.runs.length, 0);
});

test("an unexpected hc error kind is io, not hc_unavailable", async (t) => {
  const world = await newWorld(t);
  world.w.hc.failAlways("terminal.list", { kind: "internal", message: "boom" });
  expectFailure(await delegate(world), "io");
  world.w.hc.clearFailures();
  await world.assertClean();
});

test("definition not found lists the enabled ones; a disabled one is not offered", async (t) => {
  const world = await newWorld(t, { definitions: ["scout", "writer"] });
  world.catalog.defs.set("off", definition("off", { enabled: false }));
  const err = expectFailure(await delegate(world, { definition: "nope" }), "not_found");
  assert.match(err.action, /scout, writer/);
  assert.doesNotMatch(err.action, /off/);
  expectFailure(await delegate(world, { definition: "off" }), "not_found");
  await world.assertClean();
});

test("depth: refused at the limit before anything is touched; an owner below it is allowed (R19 depth from identity)", async (t) => {
  const world = await newWorld(t, { identity: ownerIdentity({ depth: 4 }) });
  const err = expectFailure(await delegate(world), "depth_exceeded");
  assert.match(err.message, /depth 4/);
  assert.equal(world.w.hc.calls.length, 0, "hc was not even asked");
  const shallow = await newWorld(t, {
    settings: settingsWith({ delegation: { maxAgentDepth: 2 } }),
    identity: ownerIdentity({ depth: 1 }),
  });
  expectOk(await delegate(shallow));
});

test("at the depth limit the child runs as a leaf and its allowed list is empty (D2)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { maxAgentDepth: 1 } }),
  });
  world.catalog.defs.set("scout", definition("scout", { agents: ["writer"] }));
  const out = expectOk(await delegate(world));
  const bootstrap = world.w.store.readBootstrap(world.w.store.locate(SCOPE_ID, out.label))!;
  assert.deepEqual(bootstrap.allowedDefinitions, []);
  assert.equal(world.runs[0]!.env.PELEGATE_ALLOWED_DEFINITIONS, "");
  // One level up the same definition keeps its list.
  const upper = await newWorld(t);
  upper.catalog.defs.set("scout", definition("scout", { agents: ["writer"] }));
  const kept = expectOk(await delegate(upper));
  assert.deepEqual(
    upper.w.store.readBootstrap(upper.w.store.locate(SCOPE_ID, kept.label))!.allowedDefinitions,
    ["writer"],
  );
});

test("a definition that takes delegate_agent away gets no agents to start, whatever its harness", async (t) => {
  const world = await newWorld(t);
  const recorded = async (frontmatter: Parameters<typeof definition>[1]) => {
    world.catalog.defs.set("scout", definition("scout", { agents: ["writer"], ...frontmatter }));
    const out = expectOk(await delegate(world));
    return world.w.store.readBootstrap(world.w.store.locate(SCOPE_ID, out.label))!
      .allowedDefinitions;
  };
  assert.deepEqual(await recorded({ excludeTools: ["delegate_agent"] }), []);
  assert.deepEqual(await recorded({ tools: ["-delegate_agent"] }), []);
  assert.deepEqual(await recorded({ noTools: true, tools: ["resume_agent"] }), []);
  assert.deepEqual(await recorded({ excludeTools: ["resume_agent"] }), ["writer"]);
  assert.deepEqual(await recorded({ tools: ["read", "-delegate_agent"] }), []);
  // A closed list keeps delegate_agent, which pelegate adds to a definition that lists agents.
  assert.deepEqual(await recorded({ tools: ["resume_agent"] }), ["writer"]);
});

test("a child owner may only delegate to its allowed definitions", async (t) => {
  const world = await newWorld(t, {
    identity: childIdentity({ depth: 1, agentDir: "/agent" }, { allowedDefinitions: ["writer"] }),
    definitions: ["scout", "writer"],
    ownerTerminal: false,
  });
  expectFailure(await delegate(world, { definition: "scout" }), "not_allowed");
  assert.equal(world.runs.length, 0);
});

test("capacity: counts only live unsettled children of this owner (R8)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { maxConcurrentChildren: 2 } }),
  });
  await world.seed({ label: "busy-1", lifecycle: "running" });
  await world.seed({ label: "busy-2", lifecycle: "accepted" });
  const err = expectFailure(await delegate(world), "capacity");
  assert.equal(err.detail?.limit, 2);
  assert.match(err.action, /stop_agent/);
});

test("capacity: settled, exited, finished and removed children free their slot", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { maxConcurrentChildren: 1 } }),
  });
  await world.seed({ label: "done", lifecycle: "settled" });
  expectOk(await delegate(world, { label: "a" }));
  const w2 = await newWorld(t, {
    settings: settingsWith({ delegation: { maxConcurrentChildren: 1 } }),
  });
  await w2.seed({ label: "gone", lifecycle: "running", terminal: "finished" });
  expectOk(await delegate(w2, { label: "b" }));
  const w3 = await newWorld(t, {
    settings: settingsWith({ delegation: { maxConcurrentChildren: 1 } }),
  });
  await w3.seed({ label: "removed", lifecycle: "running", terminal: "none" });
  expectOk(await delegate(w3, { label: "c" }));
  const w4 = await newWorld(t, {
    settings: settingsWith({ delegation: { maxConcurrentChildren: 1 } }),
  });
  await w4.seed({ label: "dead", lifecycle: "exited" });
  expectOk(await delegate(w4, { label: "d" }));
});

test("scope-wide cap: live agents of other owners and deeper levels count (R8)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { maxScopeAgents: 2 } }),
  });
  await world.seed({ label: "deep-1", owner: "child-session-a", depth: 2 });
  await world.seed({ label: "deep-2", owner: "child-session-b", depth: 3 });
  const err = expectFailure(await delegate(world), "capacity");
  assert.match(err.message, /maxScopeAgents/);
  assert.equal(err.detail?.liveInScope, 2);
});

test("scope-wide cap counts a live terminal with this scope's label and no mailbox", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { maxScopeAgents: 1 } }),
  });
  await world.w.hc.run({
    argv: ["pi"],
    cwd: WORK_DIR,
    env: {},
    labels: agentLabels({
      runId: world.w.ids.uuid(),
      ownerSessionId: "x",
      scopeId: SCOPE_ID,
      label: "stray",
    }),
    outlive_parent: true,
    no_notify: true,
  });
  expectFailure(await delegate(world), "capacity");
});

test("capacity: two parallel delegates at the limit admit exactly one", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { maxConcurrentChildren: 1 } }),
  });
  const [a, b] = await Promise.all([
    delegate(world, { label: "p1" }),
    delegate(world, { label: "p2" }),
  ]);
  const results = [a, b];
  assert.equal(results.filter((r) => r.ok).length, 1);
  expectFailure(
    results.find((r) => !r.ok)!,
    "capacity",
  );
});

test("label_taken: an explicit label held by an existing agent; invalid labels are invalid_request", async (t) => {
  const world = await newWorld(t);
  await world.seed({ label: "held", terminal: "none", lifecycle: "exited" });
  const err = expectFailure(await delegate(world, { label: "held" }), "label_taken");
  assert.match(err.action, /Omit `label`/);
  expectFailure(await delegate(world, { label: "Bad Label" }), "invalid_request");
  assert.equal(world.runs.length, 0);
});

test("label_taken: request-only remnants in a stateless mailbox reserve the label", async (t) => {
  const world = await newWorld(t);
  const mailbox = world.w.store.locate(SCOPE_ID, "remnant");
  const release = world.w.store.claim(mailbox);
  await world.w.store.append(mailbox, "request", {
    version: 1,
    kind: "request",
    id: world.w.ids.uuid(),
    runId: world.w.ids.uuid(),
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: "remnant",
    createdAt: 1,
    text: "old",
  });
  release();
  const err = expectFailure(await delegate(world, { label: "remnant" }), "label_taken");
  assert.match(err.message, /earlier agent/);
  // The remnant itself is untouched.
  assert.equal(world.w.store.list(mailbox, ["request"]).length, 1);
});

test("label_taken: a mailbox claimed by a live process is refused, not clobbered", async (t) => {
  const world = await newWorld(t);
  const release = world.w.store.claim(world.w.store.locate(SCOPE_ID, "busy"));
  t.after(release);
  expectFailure(await delegate(world, { label: "busy" }), "label_taken");
  assert.equal(world.runs.length, 0);
});

test("not_allowed: model override off, cwd override off, model outside the allowlist", async (t) => {
  const world = await newWorld(t);
  const model = expectFailure(await delegate(world, { model: "x/y" }), "not_allowed");
  assert.match(model.action, /allowAgentModelOverrides/);
  world.dirs.add("/elsewhere");
  const cwd = expectFailure(await delegate(world, { cwd: "/elsewhere" }), "not_allowed");
  assert.match(cwd.action, /allowAgentCwdOverride/);
  const on = await newWorld(t, {
    settings: settingsWith({
      delegation: { allowAgentModelOverrides: true, allowAgentCwdOverride: true },
    }),
  });
  on.catalog.allowedModels = ["good/model"];
  expectFailure(await delegate(on, { model: "bad/model" }), "not_allowed");
  on.dirs.add("/elsewhere");
  const moved = expectOk(await delegate(on, { model: "good/model", cwd: "/elsewhere" }));
  assert.equal(moved.cwd, "/elsewhere");
  assert.equal(on.runs[0]!.cwd, "/elsewhere");
  expectFailure(await delegate(on, { cwd: "/missing" }), "not_found");
});

test("too_large: a task over the payload limit fails before any mailbox mutation", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ mailbox: { payloadLimitBytes: 1024 } }),
  });
  const err = expectFailure(await delegate(world, { task: "x".repeat(2000) }), "too_large");
  assert.match(err.action, /Shorten/);
  await world.assertClean();
  expectOk(await delegate(world, { task: "x".repeat(100) }));
});

test("invalid_request: an unreadable file stops the launch before any mutation", async (t) => {
  const world = await newWorld(t);
  const err = expectFailure(
    await delegate(world, { files: ["/no/such/file.txt"] }),
    "invalid_request",
  );
  assert.match(err.message, /\/no\/such\/file\.txt/);
  await world.assertClean();
  expectFailure(await delegate(world, { task: "  " }), "invalid_request");
});

test("launch_failed: pi missing, plan failure, and hc refusing the run all roll back cleanly", async (t) => {
  const world = await newWorld(t);
  world.commands.delete("pi");
  const missing = expectFailure(await delegate(world), "launch_failed");
  assert.match(missing.action, /launch\.piCommand/);
  world.commands.set("pi", PI_PATH);
  world.catalog.planError = new Error("Agent scout lists skills pi cannot find: x");
  const planned = expectFailure(await delegate(world), "launch_failed");
  assert.match(planned.message, /skills pi cannot find/);
  world.catalog.planError = undefined;
  world.w.hc.failOnce("terminal.run", { kind: "spawn_failed", message: "no such program" });
  const spawn = expectFailure(await delegate(world, { label: "x" }), "launch_failed");
  assert.match(spawn.message, /terminal\.run/);
  assert.match(spawn.message, /no such program/);
  assert.match(spawn.message, /live terminals/);
  await world.assertClean("x");
});

test("a timed-out terminal.run that created the terminal is found by label and rolled back (FM-61)", async (t) => {
  const world = await newWorld(t);
  const real = world.w.hc.run.bind(world.w.hc);
  world.w.hc.run = async (params, signal) => {
    await real(params, signal);
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
  const err = expectFailure(await delegate(world, { label: "slow" }), "launch_failed");
  assert.match(err.message, /rolled back/);
  await world.assertClean("slow");
});

test("the child reports a startup failure: launch_failed with its stage, rolled back", async (t) => {
  const world = await newWorld(t);
  world.child = "failed";
  world.onRun = (terminal) => world.w.hc.setReadText(terminal.address, "pi: identity check failed");
  const err = expectFailure(await delegate(world, { label: "bad" }), "launch_failed");
  assert.match(err.message, /stage "identity"/);
  assert.match(err.message, /did not match/);
  await world.assertClean("bad");
});

test("startup echo: a child that started in another directory fails startup naming both, rolled back", async (t) => {
  const world = await newWorld(t);
  world.child = "ready";
  world.echo = { cwd: "/elsewhere", model: "owner/model" };
  const err = expectFailure(await delegate(world, { label: "lost" }), "launch_failed");
  assert.match(err.message, /wrong working directory/);
  assert.match(err.message, /expected "\/work" but it reported "\/elsewhere"/);
  assert.match(err.action, /delegate again/);
  assert.match(err.action, /rolled back and nothing is left running/);
  await world.assertClean("lost");
});

test("startup echo mismatch with an incomplete rollback does not claim nothing is left running", async (t) => {
  const world = await newWorld(t);
  world.child = "ready";
  world.echo = { cwd: "/elsewhere", model: "owner/model" };
  const realHello = world.w.hc.hello.bind(world.w.hc);
  let after = false;
  world.onRun = () => {
    after = true;
  };
  world.w.hc.hello = async (s) => {
    const hello = await realHello(s);
    return after ? { ...hello, core: { ...hello.core, id: "other-core" } } : hello;
  };
  const err = expectFailure(await delegate(world, { label: "stuck" }), "launch_failed");
  assert.match(err.message, /Cleanup is incomplete/);
  assert.doesNotMatch(err.action, /nothing is left running/);
  assert.match(err.action, /delegate again/);
});

test("startup echo: a child that started with another model than the plan fixed fails startup", async (t) => {
  const world = await newWorld(t);
  world.catalog.planArgs = ["--model", "anthropic/fixed"];
  world.child = "ready";
  world.echo = { cwd: "/work", model: "openai/other" };
  const err = expectFailure(await delegate(world, { label: "drift" }), "launch_failed");
  assert.match(err.message, /wrong model/);
  assert.match(err.message, /expected "anthropic\/fixed" but it reported "openai\/other"/);
  assert.match(err.action, /model list/);
  assert.doesNotMatch(err.action, /Stop the agent/);
  assert.match(err.action, /rolled back/);
  await world.assertClean("drift");
});

test("startup echo: a --model in launch.extraArgs wins over the definition's, as in the child", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { extraArgs: ["--model", "b/y"] } }),
  });
  world.catalog.planArgs = ["--model", "a/x"];
  world.child = "ready";
  world.echo = { cwd: "/work", model: "a/x" };
  const err = expectFailure(await delegate(world, { label: "stale" }), "launch_failed");
  assert.match(err.message, /expected "b\/y" but it reported "a\/x"/);
  await world.assertClean("stale");
  world.echo = { cwd: "/work", model: "b/y" };
  expectOk(await delegate(world, { label: "extra" }));
});

test("startup echo: a matching child passes, comparing real paths and model ids case-insensitively", async (t) => {
  const world = await newWorld(t);
  world.catalog.planArgs = ["--model", "Anthropic/Fixed"];
  world.realpaths.set("/work", "/real/work");
  world.child = "ready";
  world.echo = { cwd: "/real/work", model: "anthropic/fixed", sessionId: "s-1" };
  expectOk(await delegate(world, { label: "match" }));
});

test("startup echo: a child without echo fields passes", async (t) => {
  const world = await newWorld(t);
  world.child = "ready";
  expectOk(await delegate(world, { label: "old" }));
});

test("startup echo: an inherited owner model is passed in argv and asserted", async (t) => {
  const world = await newWorld(t);
  world.child = "ready";
  world.echo = { model: "openai/whatever" };
  const err = expectFailure(await delegate(world, { label: "drifted" }), "launch_failed");
  assert.match(err.message, /expected "owner\/model" but it reported "openai\/whatever"/);
  await world.assertClean("drifted");
  world.echo = { model: "owner/model" };
  expectOk(await delegate(world, { label: "inherit" }));
});

test("R6: a child that exits during startup fails fast with a screen excerpt, not after the timeout", async (t) => {
  const world = await newWorld(t);
  world.child = "exit";
  world.onRun = (terminal) => world.w.hc.setReadText(terminal.address, "error: unknown flag --foo");
  const started = world.w.clock.now();
  const pending = delegate(world, { label: "crash" });
  await world.w.clock.advanceAsync(world.w.settings.launch.statusPollMs * 2);
  const err = expectFailure(await pending, "launch_failed");
  assert.match(err.message, /exited with code 3 before it reported startup/);
  assert.match(err.message, /unknown flag --foo/);
  assert.ok(world.w.clock.now() - started < world.w.settings.launch.startupTimeoutMs);
  await world.assertClean("crash");
});

for (const events of ["from hc's finished event", "by asking hc while its event stream is down"])
  test(`R6: a child that exits while its startup is awaited fails fast, ${events}`, async (t) => {
    const world = await newWorld(t);
    world.child = "silent";
    let terminal = "";
    world.onRun = ({ address }) => void (terminal = address);
    const pending = delegate(world, { label: "crash" });
    let done = false;
    void pending.finally(() => (done = true));
    const { statusPollMs } = world.w.settings.launch;
    await world.w.clock.advanceAsync(statusPollMs * 2);
    assert.equal(done, false, "the wait has begun");
    if (events.includes("down")) world.w.hc.disconnect();
    world.w.hc.exit(terminal, { exit_code: 3 });
    await world.w.clock.advanceAsync(statusPollMs * 2);
    assert.equal(done, true, "it does not wait for the timeout");
    assert.match(expectFailure(await pending, "launch_failed").message, /exited with code 3/);
    await world.assertClean("crash");
  });

test("the screen excerpt is bounded by the diagnostic limits and keeps the tail", async (t) => {
  const world = await newWorld(t, { settings: settingsWith({ launch: { diagnosticBytes: 256 } }) });
  world.child = "exit";
  world.onRun = (terminal) =>
    world.w.hc.setReadText(terminal.address, `${"old line\n".repeat(200)}the last line`);
  const pending = delegate(world);
  await world.w.clock.advanceAsync(500);
  const err = expectFailure(await pending, "launch_failed");
  assert.match(err.message, /the last line/);
  assert.ok(err.message.length < 900, `message was ${err.message.length} characters`);
});

test("startup_timeout: bounded by launch.startupTimeoutMs, with an excerpt, rolled back", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 5000 } }),
  });
  world.child = "silent";
  world.onRun = (terminal) => world.w.hc.setReadText(terminal.address, "Trust this folder? (y/n)");
  const pending = delegate(world, { label: "stuck" });
  await world.w.clock.advanceAsync(4000);
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0, "still waiting before the timeout");
  await world.w.clock.advanceAsync(2000);
  const err = expectFailure(await pending, "startup_timeout");
  assert.match(err.message, /5000 ms/);
  assert.match(err.message, /Trust this folder/);
  assert.match(err.action, /a login can block pi\), or raise launch\.startupTimeoutMs/);
  await world.assertClean("stuck");
});

test("a late startup outcome that appears while the timeout is handled counts as success", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 5000 } }),
  });
  world.child = "late";
  const pending = delegate(world, { label: "late" });
  await world.w.clock.advanceAsync(6000);
  const out = expectOk(await pending);
  assert.equal(out.label, "late");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
});

test("a stale startup outcome of another run is ignored (resumed mailbox)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 2000 } }),
  });
  world.child = "silent";
  world.onRun = (_terminal, params) =>
    world.w.store.writeStartup(params.env.PELEGATE_MAILBOX!, {
      version: 1,
      runId: world.w.ids.uuid(),
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: "stale",
      at: 1,
      status: "ready",
    });
  const pending = delegate(world, { label: "stale" });
  await world.w.clock.advanceAsync(3000);
  expectFailure(await pending, "startup_timeout");
});

test("rollback that cannot confirm the exit keeps the mailbox and says kill sent, exit unconfirmed (FM-20)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      launch: { startupTimeoutMs: 1000 },
      delegation: { stopVerifyTimeoutMs: 1000 },
    }),
  });
  world.child = "silent";
  world.onRun = (terminal) => void world.w.hc.unkillable.add(terminal.address);
  const pending = delegate(world, { label: "zombie" });
  await world.w.clock.advanceAsync(1500);
  await world.w.clock.advanceAsync(2000);
  const err = expectFailure(await pending, "startup_timeout");
  assert.match(err.message, /kill sent, exit unconfirmed/);
  assert.match(err.message, /terminal t2/);
  assert.match(err.message, /stop_agent/);
  const mailbox = world.w.store.locate(SCOPE_ID, "zombie");
  assert.equal(world.w.store.readState(mailbox)?.lifecycle, "starting", "not marked exited");
  world.w.store.claim(mailbox)();
});

test("rollback that cannot list hc's terminals keeps the mailbox, since the child may still run (FM-20)", async (t) => {
  const world = await newWorld(t);
  world.child = "failed";
  world.onRun = () =>
    world.w.hc.failAlways("terminal.list", { kind: "timeout", message: "list timed out" });
  const err = expectFailure(await delegate(world, { label: "unseen" }), "launch_failed");
  assert.match(err.message, /hc could not be listed/);
  assert.match(err.message, /the mailbox was kept/);
  assert.equal(world.w.hc.peek("t2")?.state, "live", "nothing stopped it");
  const mailbox = world.w.store.locate(SCOPE_ID, "unseen");
  assert.equal(world.w.store.readState(mailbox)?.lifecycle, "starting");
});

test("io: a mailbox write failure releases the claim and removes what was written", async (t) => {
  const world = await newWorld(t);
  const real = world.w.store.append.bind(world.w.store);
  world.w.store.append = () => {
    throw new Error("disk full");
  };
  const err = expectFailure(await delegate(world, { label: "full" }), "io");
  assert.match(err.message, /disk full/);
  world.w.store.append = real;
  await world.assertClean("full");
  assert.equal(world.runs.length, 0);
});

test("io: a size-limit write failure from the store is too_large", async (t) => {
  const world = await newWorld(t);
  world.w.store.append = () => {
    throw new Error(
      "request would be 99 bytes, over the mailbox.protocolLimitBytes limit of 10; shorten",
    );
  };
  expectFailure(await delegate(world, { label: "big" }), "too_large");
  await world.assertClean("big");
});

// ---- abort and reload --------------------------------------------------------------------------

test("an already aborted signal does nothing", async (t) => {
  const world = await newWorld(t);
  const out = await delegate(world, {}, AbortSignal.abort());
  expectFailure(out, "aborted");
  await world.assertClean();
  assert.equal(world.runs.length, 0);
});

test("abort at every await of a launch rolls back to a clean world (A9)", async (t) => {
  let aborted = 0;
  for (let n = 1; n < 400; n++) {
    const world = await newWorld(t);
    const file = join(world.w.dir, "in.txt");
    writeFileSync(file, "input");
    const controller = new AbortController();
    let calls = 0;
    const tick = () => {
      calls += 1;
      if (calls === n) controller.abort();
    };
    const wrap = <T extends object>(target: T, names: (keyof T)[]) => {
      for (const name of names) {
        const original = (target[name] as unknown as (...a: unknown[]) => unknown).bind(target);
        (target as Record<keyof T, unknown>)[name] = (...args: unknown[]) => {
          const result = original(...args);
          if (result instanceof Promise) return result.then((v) => (tick(), v));
          tick();
          return result;
        };
      }
    };
    wrap(world.w.hc, [
      "hello",
      "list",
      "run",
      "get",
      "kill",
      "rm",
      "read",
      "interrupt",
      "serverStatus",
    ]);
    wrap(world.catalog, ["get", "list", "plan"]);
    wrap(world.deps.host, ["resolveCommand", "pathKind"]);
    wrap(world.w.evidence, ["snapshotFile", "readPage"]);
    wrap(world.w.store, [
      "scan",
      "claim",
      "writeBootstrap",
      "writeState",
      "append",
      "readState",
      "readBootstrap",
      "list",
      "readStartup",
      "remove",
    ]);
    const out = await delegate(world, { label: "abortme", files: [file] }, controller.signal);
    if (out.ok) {
      assert.ok(calls < n || controller.signal.aborted, `launch ${n} succeeded without noticing`);
      if (calls < n) {
        // The abort point lies beyond the whole launch: every earlier point was exercised.
        assert.equal((await world.pelegateTerminals()).length, 1);
        t.diagnostic(`launch has ${calls} abortable awaits; ${aborted} aborted runs checked`);
        return;
      }
      continue;
    }
    aborted += 1;
    assert.equal(out.error.code, "aborted", `n=${n}: ${out.error.message}`);
    await world.assertClean("abortme");
  }
  assert.fail("the launch never completed within 400 abort points");
});

test("dispose mid-launch (a /reload) aborts and rolls back, and a fresh instance works", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 600000 } }),
  });
  world.child = "silent";
  const pending = delegate(world, { label: "reload" });
  await world.w.clock.advanceAsync(1000);
  assert.equal(world.runs.length, 1, "the child was launched and is waiting");
  world.svc.dispose();
  const err = expectFailure(await pending, "aborted");
  assert.match(err.message, /reloading/);
  await world.assertClean("reload");
  // A disposed instance refuses new work; the rebuilt one launches.
  expectFailure(await delegate(world), "aborted");
  world.rebuild();
  world.child = "ready";
  expectOk(await delegate(world, { label: "after" }));
});

test("hc errors of kind aborted surface as aborted, not as a failure", async (t) => {
  const world = await newWorld(t);
  world.w.hc.failOnce("terminal.run", { kind: "aborted", message: "request aborted" });
  const pending = delegate(world, { label: "h" });
  await world.w.clock.advanceAsync(world.w.settings.launch.statusPollMs * 2);
  expectFailure(await pending, "aborted");
  await world.assertClean("h");
});

test("every outcome is traced", async (t) => {
  const world = await newWorld(t);
  expectOk(await delegate(world, { label: "traced" }));
  expectFailure(await delegate(world, { definition: "nope" }), "not_found");
  assert.deepEqual(
    world.w.trace.of("delegation.delegate").map((s) => [s.outcome, s.code]),
    [
      ["ok", undefined],
      ["error", "not_found"],
    ],
  );
});

// ---- review fixes ------------------------------------------------------------------------------

test("a starting state written by another owner counts toward the scope cap until the startup window passes", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      delegation: { maxScopeAgents: 1 },
      launch: { startupTimeoutMs: 10000 },
    }),
  });
  await world.seed({
    label: "theirs",
    owner: "other-owner",
    lifecycle: "starting",
    terminal: "none",
  });
  expectFailure(await delegate(world), "capacity");
  await world.w.clock.advanceAsync(10001);
  expectOk(await delegate(world));
});

test("stop refuses an agent whose launch has not returned, then works after it", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      launch: { startupTimeoutMs: 600000 },
      delegation: { stopGraceMs: 0 },
    }),
  });
  world.child = "silent";
  const pending = delegate(world, { label: "booting" });
  await world.w.clock.advanceAsync(300);
  const refused = expectFailure(await world.svc.stop("booting"), "not_live");
  assert.match(refused.message, /still starting/);
  assert.match(refused.action, /after delegate_agent or resume_agent returns/);
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.notEqual(
    world.w.store.readState(world.w.store.locate(SCOPE_ID, "booting"))?.lifecycle,
    "exited",
  );
  world.svc.dispose();
  await pending;
});

test("a terminal hc creates after a timed-out run is found by the second look and removed", async (t) => {
  const world = await newWorld(t);
  const real = world.w.hc.run.bind(world.w.hc);
  const realList = world.w.hc.list.bind(world.w.hc);
  let params: Parameters<typeof real>[0] | undefined;
  world.w.hc.run = async (p) => {
    params = p;
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
  let created = false;
  world.w.hc.list = async (p, s) => {
    const out = await realList(p, s);
    if (!created && p.labels?.["pelegate.run"] !== undefined) {
      created = true; // hc finishes the spawn right after the first look
      await real(params!);
    }
    return out;
  };
  const pending = delegate(world, { label: "late-spawn" });
  await world.w.clock.advanceAsync(world.w.settings.launch.statusPollMs * 2);
  expectFailure(await pending, "launch_failed");
  assert.ok(created);
  await world.assertClean("late-spawn");
});

test("a timed-out run that never produces a terminal logs the run id for recovery", async (t) => {
  const world = await newWorld(t);
  world.w.hc.failOnce("terminal.run", { kind: "timeout", message: "no answer" });
  const pending = delegate(world, { label: "never" });
  await world.w.clock.advanceAsync(world.w.settings.launch.statusPollMs * 2);
  expectFailure(await pending, "launch_failed");
  const warn = world.w.logger.at("warn").find((l) => /did not complete/.test(l.message));
  assert.ok(warn, "expected a warning naming the run id");
  assert.match(warn.message, /pelegate\.run=/);
  await world.assertClean("never");
});

test("rollback text follows terminate's status: a refused kill does not claim a kill was sent", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { startupTimeoutMs: 1000 } }),
  });
  world.child = "silent";
  const realHello = world.w.hc.hello.bind(world.w.hc);
  let after = false;
  world.onRun = () => {
    after = true;
  };
  world.w.hc.hello = async (s) => {
    const hello = await realHello(s);
    return after ? { ...hello, core: { ...hello.core, id: "other-core" } } : hello;
  };
  const pending = delegate(world, { label: "foreign" });
  await world.w.clock.advanceAsync(2000);
  const err = expectFailure(await pending, "startup_timeout");
  assert.match(err.message, /left running because its run label or hc core did not match/);
  assert.doesNotMatch(err.message, /kill sent/);
  assert.match(err.message, /run id /);
});

test("the diagnostic screen read happens once after launch.startDiagnosticTimeoutMs and the wait continues", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      launch: { startDiagnosticTimeoutMs: 2000, startupTimeoutMs: 600000 },
    }),
  });
  world.child = "silent";
  world.onRun = (terminal) => world.w.hc.setReadText(terminal.address, "loading extensions...");
  const pending = delegate(world, { label: "slowstart" });
  await world.w.clock.advanceAsync(1500);
  assert.equal(world.w.hc.callsTo("terminal.read").length, 0);
  await world.w.clock.advanceAsync(1000);
  await world.w.clock.advanceAsync(5000);
  assert.equal(world.w.hc.callsTo("terminal.read").length, 1, "exactly one diagnostic read");
  assert.ok(world.w.logger.at("info").some((l) => /loading extensions/.test(l.message)));
  world.svc.dispose();
  await pending;
});

// ---- screen reads must not hold the request connection (#483) ------------------------------------

/**
 * hc's one request connection: a history read of a live, repainting full-screen program does not
 * return for `ms`, and every later call waits behind it. The screen alone is returned at once.
 */
function holdHistoryReads(world: DelegationWorld, ms: number): void {
  const { hc, clock } = world.w;
  let line: Promise<unknown> = Promise.resolve();
  const queued = <T>(run: () => Promise<T>, holdMs = 0): Promise<T> => {
    const turn = line.then(async () => {
      if (holdMs > 0) await clock.sleep(holdMs);
      return run();
    });
    line = turn.catch(() => undefined);
    return turn;
  };
  const get = hc.get.bind(hc);
  hc.get = (terminal, signal) => queued(() => get(terminal, signal));
  const interrupt = hc.interrupt.bind(hc);
  hc.interrupt = (terminal, params, signal) => queued(() => interrupt(terminal, params, signal));
  const read = hc.read.bind(hc);
  hc.read = (terminal, params, signal) =>
    queued(
      () => read(terminal, params, signal),
      (params.lines ?? 0) > 0 && hc.peek(terminal)?.state === "live" ? ms : 0,
    );
}

const readLines = (world: DelegationWorld) =>
  world.w.hc.callsTo("terminal.read").map((c) => (c.params as { lines?: number }).lines);

test("neither a launch nor an interrupt waits for a history read after the diagnostic (#483)", async (t) => {
  const world = await newWorld(t);
  const other = expectOk(await delegate(world, { label: "other" }));
  holdHistoryReads(world, 25_000);
  // Ready only once the owner has read its screen.
  world.child = "late";
  let settled = false;
  const pending = delegate(world, { label: "slow" }).finally(() => (settled = true));
  await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs + 500);
  assert.equal(settled, true, "the launch is over");
  expectOk(await pending);
  let interrupted = false;
  void world.w.hc.interrupt(other.terminalId, {}).then(() => (interrupted = true));
  await world.w.clock.advanceAsync(0);
  assert.equal(interrupted, true, "the interrupt is not behind a read");
  assert.deepEqual(readLines(world), [0]);
});

test("an interrupt sent while a launch is still waiting is not held up (#483)", async (t) => {
  const world = await newWorld(t);
  const other = expectOk(await delegate(world, { label: "other" }));
  holdHistoryReads(world, 25_000);
  world.child = "silent";
  const pending = delegate(world, { label: "slow" });
  await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs + 500);
  let interrupted = false;
  void world.w.hc.interrupt(other.terminalId, {}).then(() => (interrupted = true));
  await world.w.clock.advanceAsync(0);
  assert.equal(interrupted, true, "the interrupt is not behind a read");
  assert.equal(readLines(world).length, 1, "the diagnostic read happened");
  world.svc.dispose();
  await pending;
});

test("a live child is read for its visible screen only; an exited one keeps its history (#483)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      launch: { startDiagnosticTimeoutMs: 1000, startupTimeoutMs: 3000 },
    }),
  });
  world.child = "silent";
  const pending = delegate(world, { label: "hung" });
  await world.w.clock.advanceAsync(3500);
  expectFailure(await pending, "startup_timeout");
  const failLaunch = async (label: string) => {
    const launch = delegate(world, { label });
    await world.w.clock.advanceAsync(500);
    expectFailure(await launch, "launch_failed");
  };
  world.child = "failed";
  await failLaunch("refused");
  assert.deepEqual(readLines(world), [0, 0, 0], "diagnostic, timeout, reported failure");
  world.child = "exit";
  await failLaunch("crashed");
  assert.deepEqual(readLines(world).slice(3), [world.w.settings.inspect.lines]);
});

/** "first line" has scrolled above a two-line screen. */
const SCROLLED = "first line\nmiddle\nlast line";

test("an excerpt of a child that exited after reporting failed keeps its history (#483)", async (t) => {
  const world = await newWorld(t);
  world.child = "failed";
  world.onRun = (terminal) => {
    world.w.hc.setReadText(terminal.address, SCROLLED, { screenRows: 2 });
    world.w.hc.exit(terminal.address, { exit_code: 3 });
  };
  const pending = delegate(world, { label: "gone" });
  await world.w.clock.advanceAsync(500);
  const err = expectFailure(await pending, "launch_failed");
  assert.match(err.message, /failed to start at stage/);
  assert.match(err.message, /first line/);
  assert.deepEqual(readLines(world), [world.w.settings.inspect.lines]);
});

test("a child that exits during the screen read is read again with its history (#483)", async (t) => {
  for (const exits of [true, false]) {
    const world = await newWorld(t);
    world.child = "failed";
    world.onRun = (terminal) =>
      world.w.hc.setReadText(terminal.address, SCROLLED, { screenRows: 2 });
    const read = world.w.hc.read.bind(world.w.hc);
    world.w.hc.read = async (terminal, params, signal) => {
      const out = await read(terminal, params, signal);
      if (exits && params.lines === 0) world.w.hc.exit(terminal, { exit_code: 3 });
      return out;
    };
    const pending = delegate(world, { label: "racing" });
    await world.w.clock.advanceAsync(500);
    const err = expectFailure(await pending, "launch_failed");
    assert.match(err.message, /last line/);
    assert.equal(err.message.includes("first line"), exits);
    assert.deepEqual(readLines(world), exits ? [0, world.w.settings.inspect.lines] : [0]);
  }
});

// ---- Claude Code children ------------------------------------------------------------------------

const CLAUDE_PATH = "/opt/claude/bin/claude";
const CLAUDE_RUNTIME = { nodePath: "/opt/node", mainPath: "/opt/pelegate/src/cli/main.ts" };
async function claudeWorld(
  t: Parameters<typeof newWorld>[0],
  options: Parameters<typeof newWorld>[1] = {},
) {
  const world = await newWorld(t, options);
  world.catalog.defs.set("claudey", definition("claudey", { harness: "claude" }));
  world.commands.set("claude", CLAUDE_PATH);
  world.svc = new Delegation({
    ...world.deps,
    claudeRuntime: CLAUDE_RUNTIME,
  });
  return world;
}

test("harness claude launches the resolved claude executable with no pi flags", async (t) => {
  const world = await claudeWorld(t);
  world.child = "ready";
  expectOk(await delegate(world, { definition: "claudey", label: "cl" }));
  const argv = world.runs[0]!.argv;
  assert.equal(argv[3], CLAUDE_PATH);
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(!argv.includes("--extension") && !argv.includes("--approve"));
  // Negative control: a pi definition in the same world still launches pi.
  expectOk(await delegate(world, { label: "pi" }));
  assert.equal(world.runs[1]!.argv[3], PI_PATH);
});

test("harness claude: a per-call model is passed with --model, a per-call thinking reaches the plan (#68)", async (t) => {
  const world = await claudeWorld(t, {
    settings: settingsWith({ delegation: { allowAgentModelOverrides: true } }),
  });
  world.child = "ready";
  expectOk(await delegate(world, { definition: "claudey", label: "cl", model: "claude-haiku" }));
  const argv = world.runs[0]!.argv;
  assert.equal(argv[argv.indexOf("--model") + 1], "claude-haiku");
  expectOk(await delegate(world, { definition: "claudey", label: "cl2", thinking: "high" }));
  assert.equal(world.catalog.plans.at(-1)!.options.thinking, "high");
});

test("harness claude: an owner model is passed on only when Claude Code can take it (#68)", async (t) => {
  const cases = [
    ["anthropic/claude-haiku-5-5", "claude-haiku-5-5", "owner"],
    ["openai/gpt-5", undefined, "host default"],
  ] as const;
  for (const [ownerModel, launched, source] of cases) {
    const world = await claudeWorld(t);
    world.child = "ready";
    world.catalog.inheritedModel = claudeInheritedModel;
    world.svc = new Delegation({
      ...world.deps,
      claudeRuntime: CLAUDE_RUNTIME,
      ownerModel: () => ownerModel,
    });
    const result = expectOk(await delegate(world, { definition: "claudey", label: "cl" }));
    const argv = world.runs[0]!.argv;
    assert.equal(
      argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined,
      launched,
    );
    assert.equal(result.model, launched);
    assert.equal(result.modelSource, source);
  }
});

test("a model override names cause and action when the gate is off or the pattern list excludes it", async (t) => {
  const off = await newWorld(t);
  const gate = expectFailure(await delegate(off, { model: "p/m" }), "not_allowed");
  assert.match(gate.message, /delegation\.allowAgentModelOverrides is false/);
  assert.match(gate.action, /to true in their global \(not project\) pelegate settings/);
  const on = await newWorld(t, {
    settings: settingsWith({
      delegation: { allowAgentModelOverrides: true, allowedAgentModels: ["anthropic/*"] },
    }),
  });
  on.catalog.allowedModels = [];
  const listed = expectFailure(await delegate(on, { model: "p/m" }), "not_allowed");
  assert.match(listed.message, /"p\/m".*not in delegation\.allowedAgentModels/s);
  assert.match(
    listed.action,
    /Add a matching pattern to delegation\.allowedAgentModels.*omit `model`/,
  );
});

test("harness claude: a missing claude executable names launch.claudeCommand", async (t) => {
  const world = await claudeWorld(t);
  world.commands.delete("claude");
  const err = expectFailure(await delegate(world, { definition: "claudey" }), "launch_failed");
  assert.match(err.action, /launch\.claudeCommand/);
});

test("harness claude: resume is refused with a named error", async (t) => {
  const world = await claudeWorld(t);
  const { mailbox, state } = await world.seed({
    label: "old",
    definition: "claudey",
    lifecycle: "settled",
    terminal: "none",
    sessionId: "11111111-1111-4111-8111-111111111111",
  });
  world.w.store.writeState(mailbox, { ...state, childHarness: "claude" });
  const out = await world.svc.resume({
    session: "11111111-1111-4111-8111-111111111111",
    task: "again",
  });
  if (out.ok) assert.fail("resume of a Claude child should be refused");
  assert.match(out.error.message, /resuming a Claude Code child is not supported/);
});

test("harness claude: a trust prompt on screen fails fast with the action to accept it", async (t) => {
  const world = await claudeWorld(t);
  world.child = "silent";
  world.onRun = (terminal) =>
    world.w.hc.setReadText(terminal.address, "Do you trust the files in this folder?\n1. Yes");
  const started = world.w.clock.now();
  const pending = delegate(world, { definition: "claudey", label: "trust" });
  await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs * 2);
  const err = expectFailure(await pending, "launch_failed");
  assert.match(err.message, /folder-trust prompt/);
  assert.match(err.action, /Run `claude` once in \/work and accept the trust prompt/);
  assert.ok(world.w.clock.now() - started < world.w.settings.launch.startupTimeoutMs);
  await world.assertClean("trust");
});

test("harness claude: the trust prompt is found without waiting for a history read (#483)", async (t) => {
  const world = await claudeWorld(t);
  holdHistoryReads(world, 25_000);
  world.child = "silent";
  world.onRun = (terminal) =>
    world.w.hc.setReadText(terminal.address, "Do you trust the files in this folder?\n1. Yes");
  let settled = false;
  const pending = delegate(world, { definition: "claudey", label: "trust" }).finally(
    () => (settled = true),
  );
  await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs + 500);
  assert.equal(settled, true, "the launch failed fast");
  assert.match(expectFailure(await pending, "launch_failed").message, /folder-trust prompt/);
  assert.deepEqual(readLines(world), [0, 0], "the check and the excerpt");
});

/** A folder-trust screen recorded from Claude Code 2.1.358, with its paths replaced. */
const trustScreen = (name: "folder" | "repository" | "worktree") =>
  readFileSync(new URL(`../../test/fixtures/claude-trust/${name}.txt`, import.meta.url), "utf8");

/** A Claude child that never reports startup, in a terminal showing `screen` and `status`. */
async function silentClaude(
  t: Parameters<typeof newWorld>[0],
  screen: string,
  status?: HcStatus,
  options: Parameters<typeof newWorld>[1] = {},
) {
  const world = await claudeWorld(t, options);
  world.child = "silent";
  world.onRun = (terminal) => {
    world.w.hc.setReadText(terminal.address, screen);
    if (status) world.w.hc.setStatus(terminal.address, status);
  };
  return world;
}

// hc's status for the dialog, as recorded with Claude Code 2.1.358.
const TRUST_STATUS: HcStatus = {
  app: "claude-code",
  kind: "permission",
  msg: "trust this folder",
  state: "blocked",
};

for (const [name, screen, status] of [
  ["a subfolder's screen", trustScreen("repository"), undefined],
  ["a worktree's screen", trustScreen("worktree"), undefined],
  ["hc's status over a screen of unknown wording", "A question of a later version", TRUST_STATUS],
] as const)
  test(`harness claude: the trust prompt ends the launch early, by ${name} (#515)`, async (t) => {
    const world = await silentClaude(t, screen, status);
    const pending = delegate(world, { definition: "claudey", label: "trust" });
    let settled = false;
    void pending.finally(() => (settled = true));
    await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs * 2);
    assert.equal(settled, true, "it does not wait for the time limit");
    const err = expectFailure(await pending, "launch_failed");
    assert.match(err.message, /folder-trust prompt for \/work\. pelegate never answers it/);
    assert.match(err.action, /Run `claude` once in \/work .*start the agent again/);
    assert.equal(world.w.hc.callsTo("terminal.send").length, 0);
    assert.equal(world.w.hc.callsTo("terminal.keys").length, 0);
    await world.assertClean("trust");
  });

test("harness claude: a startup report that arrives during the trust check counts (#515)", async (t) => {
  const world = await silentClaude(t, trustScreen("repository"));
  world.child = "late"; // the report is written by the first screen read
  const pending = delegate(world, { definition: "claudey", label: "trust" });
  await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs * 2);
  assert.equal(expectOk(await pending).label, "trust");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
});

test("harness claude: a cancellation during the trust check aborts the launch (#515)", async (t) => {
  const world = await silentClaude(t, trustScreen("repository"));
  const controller = new AbortController();
  const read = world.w.hc.read.bind(world.w.hc);
  world.w.hc.read = (terminal, params, signal) => {
    controller.abort();
    return read(terminal, params, signal);
  };
  const pending = delegate(world, { definition: "claudey", label: "trust" }, controller.signal);
  await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs * 2);
  expectFailure(await pending, "aborted");
  await world.assertClean("trust");
});

test("harness claude: an unrecognized prompt ends in the time limit, worded for Claude Code (#515)", async (t) => {
  const world = await silentClaude(
    t,
    "Choose a login method",
    { ...TRUST_STATUS, msg: "log in" },
    { settings: settingsWith({ launch: { startupTimeoutMs: 5000 } }) },
  );
  const pending = delegate(world, { definition: "claudey", label: "other" });
  await world.w.clock.advanceAsync(6000);
  const err = expectFailure(await pending, "startup_timeout");
  assert.match(err.action, /Run `claude` once in \/work .*launch\.startupTimeoutMs/);
  assert.doesNotMatch(`${err.message} ${err.action}`, /\bpi\b|screen output above/);
  await world.assertClean("other");
});

test("harness claude: a child that exits during startup is not blamed on pi (#515)", async (t) => {
  const world = await claudeWorld(t);
  world.child = "exit";
  const pending = delegate(world, { definition: "claudey" });
  await world.w.clock.advanceAsync(500);
  const err = expectFailure(await pending, "launch_failed");
  assert.match(err.action, /while Claude Code started/);
  assert.doesNotMatch(err.action, /\bpi\b/);
});

test("a pi child whose screen shows that phrase is not treated as a trust failure", async (t) => {
  const world = await newWorld(t);
  world.child = "silent";
  world.onRun = (terminal) =>
    world.w.hc.setReadText(terminal.address, "Do you trust the files in this folder?");
  const pending = delegate(world, { label: "pitrust" });
  await world.w.clock.advanceAsync(world.w.settings.launch.startDiagnosticTimeoutMs * 3);
  let settled = false;
  void pending.then(() => (settled = true));
  await world.w.clock.advanceAsync(0);
  assert.equal(settled, false);
  world.svc.dispose();
  await pending;
});

test("a name whose override was not applied is refused with its cause and action", async (t) => {
  const world = await newWorld(t);
  const list = world.catalog.list.bind(world.catalog);
  world.catalog.list = async () => ({
    ...(await list()),
    refused: new Map([["narrowed", { cause: "the override is broken", action: "fix the file" }]]),
  });
  const refused = expectFailure(await delegate(world, { definition: "narrowed" }), "not_allowed");
  assert.equal(refused.message, "the override is broken");
  assert.equal(refused.action, "fix the file");
  assert.equal(world.runs.length, 0);
  expectFailure(await delegate(world, { definition: "nobody" }), "not_found");
});
