import assert from "node:assert/strict";
import test from "node:test";
import type { AgentListing, AgentStatus } from "@jszaday/pelegate/ports/services";
import {
  assertJsonRoundTrip,
  makeToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { listAgents } from "@jszaday/pelegate/tools/list-agents";

const status = (patch: Partial<AgentStatus> = {}): AgentStatus => ({
  label: "reviewer",
  runId: "11111111-1111-4111-8111-111111111111",
  definition: "reviewer",
  terminalId: "t-1",
  lifecycle: "running",
  liveness: "live",
  activity: "working",
  depth: 0,
  ...patch,
});

const listing = (patch: Partial<AgentListing> = {}): AgentListing => ({
  agents: [status()],
  definitions: [{ name: "reviewer", origin: "builtin", enabled: true, harness: "pi" }],
  warnings: [],
  ...patch,
});

test("list_agents: schema takes only include_finished and survives a JSON round trip", () => {
  const t = registerOne(listAgents);
  assert.deepEqual(t.properties(), ["include_finished"]);
  assertJsonRoundTrip(t.schema);
});

test("list_agents: include_finished reaches the service; omitted it is not set", async () => {
  const h = makeToolContext();
  const t = registerOne(listAgents, { ctx: h.ctx });
  await t.run({ include_finished: true });
  await t.run({});
  const calls = h.stubs.inspection.callsOf("listAgents");
  assert.deepEqual(calls[0]![1], { includeFinished: true });
  assert.deepEqual(calls[1]![1], {});
});

test("list_agents: hidden finished agents are counted with how to see them", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({ agents: [], hiddenFinished: 3 }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(run.text, /^You own no unfinished agents\.$/m);
  assert.match(run.text, /^3 finished hidden; call list_agents with include_finished: true/m);
  assert.equal((run.details as { hiddenFinished: number }).hiddenFinished, 3);
  // Negative control: nothing hidden, no such line.
  h.stubs.inspection.setResult("listAgents", { ok: true, value: listing() });
  assert.doesNotMatch((await registerOne(listAgents, { ctx: h.ctx }).run({})).text, /hidden/);
});

// Terms that belong to herdsman's supervisor or herdr model and must not reach the model.
const FORBIDDEN = /supervisor|coordinator|manager|workspace|herdr|herdsman|pane|worktree/i;

test("list_agents: metadata and guidelines have no forbidden terms", () => {
  const t = registerOne(listAgents);
  assert.equal(t.tool.name, "list_agents");
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptSnippet, t.tool.promptGuidelines]),
    FORBIDDEN,
  );
});

test("list_agents: promptGuidelines port the delegation, ownership, handoff and unresolved guidance", () => {
  const t = registerOne(listAgents);
  const guidelines = t.tool.promptGuidelines ?? [];
  assert.equal(guidelines.length, 4);
  const text = guidelines.join("\n");
  assert.match(text, /Delegate bounded execution work/);
  assert.match(text, /execution ownership of that assignment to the agent until it resolves/);
  assert.match(text, /prefer resume_agent/);
  assert.match(text, /inspect_agent/);
  assert.match(text, /read_agent_transcript/);
  assert.match(text, /end the turn without concluding/);
  assert.equal(t.tool.promptSnippet, "Delegate and coordinate work with owned asynchronous agents");
});

const CONTROL_TOOLS = ["steer_agent", "interrupt_agent", "reply_agent", "stop_agent"];

test("list_agents: the guidelines name each restored control tool", () => {
  const text = (registerOne(listAgents).tool.promptGuidelines ?? []).join("\n");
  for (const name of CONTROL_TOOLS) assert.ok(text.includes(name), name);
});

test("list_agents: every row shows label, definition, lifecycle, liveness, activity and terminal", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({
      agents: [
        status({ label: "reviewer", terminalId: "t-1" }),
        status({
          label: "scout-1",
          definition: "scout",
          lifecycle: "settled",
          liveness: "finished",
          activity: "done",
          terminalId: undefined,
        }),
      ],
    }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.equal(run.isError, false);
  assert.match(run.text, /^Agents you own \(2\):/m);
  assert.match(
    run.text,
    /^- reviewer: definition reviewer, lifecycle running, liveness live, activity working, terminal t-1\.$/m,
  );
  assert.match(
    run.text,
    /^- scout-1: definition scout, lifecycle settled, liveness finished, activity done, terminal none\.$/m,
  );
});

test("list_agents: negative control, a row missing from the service result is missing from the text", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", { ok: true, value: listing() });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(run.text, /^- reviewer:/m);
  assert.doesNotMatch(run.text, /scout-1/);
});

test("list_agents: definitions show origin and enabled state; models and warnings are listed", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({
      definitions: [
        { name: "reviewer", origin: "builtin", enabled: true, harness: "pi" },
        { name: "quick", origin: "global", enabled: true, harness: "pi", model: "q/n" },
        { name: "ship", origin: "project", enabled: false, harness: "claude", model: "p/m" },
      ],
      models: ["p/m", "q/n"],
      warnings: ["skipped broken.md: frontmatter is not valid YAML; fix the file and run /reload."],
    }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(run.text, /^- reviewer \(builtin, harness pi\)$/m);
  assert.match(run.text, /^- quick \(harness pi, model q\/n\)$/m);
  assert.match(run.text, /^Disabled: ship\.$/m);
  assert.doesNotMatch(run.text, /^- ship/m);
  assert.doesNotMatch(run.text, /enabled/);
  assert.match(run.text, /Models you may pass as `model`: patterns p\/m, q\/n \(/);
  assert.match(run.text, /^Warning: skipped broken\.md/m);
});

test("list_agents: overrides off says how to turn them on, and an empty list says any model", async () => {
  const h = makeToolContext();
  const t = registerOne(listAgents, { ctx: h.ctx });
  h.stubs.inspection.setResult("listAgents", { ok: true, value: listing() });
  const off = (await t.run({})).text;
  assert.doesNotMatch(off, /Models you may pass/);
  assert.match(
    off,
    /Model overrides are off.*delegation\.allowAgentModelOverrides to true.*global \(not project\)/,
  );
  h.stubs.inspection.setResult("listAgents", { ok: true, value: listing({ models: [] }) });
  const any = (await t.run({})).text;
  assert.match(any, /Models you may pass as `model`: any model\./);
  assert.doesNotMatch(any, /Model overrides are off/);
});

test("list_agents: an empty roster says so and points at delegate_agent", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({ agents: [], definitions: [] }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(run.text, /You own no agents\. Start one with delegate_agent\./);
  assert.match(run.text, /No agent definitions are available\./);
});

test("list_agents: the caller's signal reaches the service", async () => {
  const h = makeToolContext();
  const ac = new AbortController();
  await registerOne(listAgents, { ctx: h.ctx }).run({}, ac.signal);
  const [[signal]] = h.stubs.inspection.callsOf("listAgents");
  assert.equal(signal, ac.signal);
});

test("list_agents: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.inspection.fail(
    "listAgents",
    serviceError({
      code: "hc_unavailable",
      message: "hc is not running.",
      action: "Start hc, then call list_agents again.",
    }),
  );
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    "hc is not running.\nAction: Start hc, then call list_agents again.\n(code: hc_unavailable)",
  );
});

test("list_agents: usage is listed per agent; an agent without usage shows none", async () => {
  const h = makeToolContext();
  const usage = { input: 8, output: 769, cacheRead: 0, cacheWrite: 0, cost: 0.157 };
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({
      agents: [status({ usage, treeUsage: usage }), status({ label: "old", terminalId: "t-2" })],
    }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  // Own usage equal to the tree usage is said once.
  assert.match(run.text, /^- reviewer: .*terminal t-1, usage ↑8 ↓769 \$0\.157\.$/m);
  assert.match(run.text, /^- old: .*terminal t-2\.$/m);
  const agents = (run.details as { agents: Record<string, unknown>[] }).agents;
  assert.deepEqual(agents[0]!["treeUsage"], usage);
  assert.equal("usage" in agents[1]!, false);
});

test("list_agents: context fill is listed per agent; an agent without it shows none", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({
      agents: [status({ contextPercent: 42 }), status({ label: "old", terminalId: "t-2" })],
    }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(run.text, /^- reviewer: .*terminal t-1, context 42%\.$/m);
  assert.match(run.text, /^- old: .*terminal t-2\.$/m, "no clause without a reported fill");
  const agents = (run.details as { agents: Record<string, unknown>[] }).agents;
  assert.equal(agents[0]!["contextPercent"], 42);
  assert.equal("contextPercent" in agents[1]!, false);
});

test("list_agents: an agent's running background tasks show count and ids; none, no clause", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({
      agents: [
        status({ backgroundTasks: { count: 12, ids: ["bg1", "bg2", "bg3"] } }),
        status({ label: "solo", backgroundTasks: { count: 1, ids: ["bg9"] } }),
        status({ label: "idle" }),
      ],
    }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(
    run.text,
    /reviewer:.*, 12 background tasks running \(bg1, bg2, bg3 \(\+9 more\)\)\./,
  );
  assert.match(run.text, /solo:.*, 1 background task running \(bg9\)\./);
  assert.doesNotMatch(run.text, /idle:.*background/);
  const details = run.details as { agents: Array<{ backgroundTasks?: unknown }> };
  assert.deepEqual(details.agents[0]!.backgroundTasks, { count: 12, ids: ["bg1", "bg2", "bg3"] });
  assert.equal(details.agents[2]!.backgroundTasks, undefined);
});

test("list_agents: details.definitions carry each definition's harness, not only the text rows", async () => {
  const h = makeToolContext();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({
      definitions: [
        { name: "scout", origin: "builtin", enabled: true, harness: "pi" },
        { name: "cc", origin: "global", enabled: true, harness: "claude" },
      ],
    }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.deepEqual((run.details as { definitions: unknown }).definitions, [
    { name: "scout", harness: "pi" },
    { name: "cc", harness: "claude" },
  ]);
  // The text rows agree with the structured result.
  assert.match(run.text, /^- cc \(harness claude\)$/m);
  // The default origin is omitted; a non-default origin is shown.
  assert.match(run.text, /^- scout \(builtin, harness pi\)$/m);
});

test("list_agents: an agent holding a tool call reads awaiting-approval with tool, id and time left", async () => {
  const h = makeToolContext();
  const now = h.ctx.clock.now();
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: listing({
      agents: [
        status({ pendingApproval: { id: "appr-1", tool: "bash", expiresAt: now + 185_000 } }),
        status({ label: "other" }),
      ],
    }),
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(run.text, /awaiting-approval: bash \(approval appr-1, 3m 05s left\)/);
  assert.equal((run.text.match(/awaiting-approval/g) ?? []).length, 1, "only the holder");
  assert.deepEqual(
    (run.details as { agents: { pendingApproval?: unknown }[] }).agents[0]!.pendingApproval,
    {
      id: "appr-1",
      tool: "bash",
      expiresAt: now + 185_000,
    },
  );
});

test("list_agents: a neutral definition shows its default harness and the other", async () => {
  const h = makeToolContext();
  const any = (name: string, defaultHarness: "pi" | "claude", runsOn: ("pi" | "claude")[]) => ({
    name,
    origin: "global" as const,
    enabled: true,
    harness: "any" as const,
    defaultHarness,
    runsOn,
  });
  h.stubs.inspection.setResult("listAgents", {
    ok: true,
    value: {
      agents: [],
      warnings: [],
      definitions: [
        any("a", "pi", ["pi", "claude"]),
        any("b", "claude", ["pi", "claude"]),
        any("c", "claude", ["pi"]),
        any("d", "pi", ["pi"]),
      ],
    },
  });
  const run = await registerOne(listAgents, { ctx: h.ctx }).run({});
  assert.match(run.text, /^- a \(harness pi \(default; also claude\)\)$/m);
  assert.match(run.text, /^- b \(harness claude \(default; also pi\)\)$/m);
  assert.match(run.text, /^- c \(harness claude \(default, refused; also pi\)\)$/m);
  assert.match(run.text, /^- d \(harness pi \(default; not claude\)\)$/m);
});
