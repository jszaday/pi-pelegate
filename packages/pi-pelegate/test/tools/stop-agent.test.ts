import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  makeToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { stopAgent } from "@jszaday/pelegate/tools/stop-agent";

const stopped = {
  label: "reviewer",
  stopped: ["reviewer", "child-a"],
  removed: ["t-1", "t-2"],
  tasks: [],
  sessionFile: "/home/test/.pi/agent/sessions/reviewer.jsonl",
  warnings: ["could not remove t-3"],
};

test("stop_agent: schema has only agent and round-trips", () => {
  const t = registerOne(stopAgent);
  assert.deepEqual(t.properties(), ["agent"]);
  assertJsonRoundTrip(t.schema);
});

test("stop_agent: metadata ports the description and avoids herdsman wording", () => {
  const t = registerOne(stopAgent);
  assert.equal(t.tool.name, "stop_agent");
  assert.match(t.tool.description, /abandoning unfinished assignments/);
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|manager|chief|project/i,
  );
});

test("stop_agent: success lists stopped labels, removed terminals, the kept session and warnings", async () => {
  const h = makeToolContext();
  h.stubs.delegation.setResult("stop", { ok: true, value: stopped });
  const run = await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "reviewer" });
  assert.equal(run.isError, false);
  assert.match(run.text, /Stopped agent "reviewer"\./);
  assert.match(run.text, /Stopped labels: reviewer, child-a\./);
  assert.match(run.text, /Removed terminals: t-1, t-2\./);
  assert.match(
    run.text,
    /Saved session kept at \/home\/test\/\.pi\/agent\/sessions\/reviewer\.jsonl; resume_agent can continue it\./,
  );
  assert.match(run.text, /Warning: could not remove t-3/);
  assert.deepEqual(h.stubs.delegation.callsOf("stop")[0], ["reviewer", undefined]);
});

test("stop_agent: without a kept session file, says resume_agent cannot continue it", async () => {
  const h = makeToolContext();
  h.stubs.delegation.setResult("stop", {
    ok: true,
    value: { label: "reviewer", stopped: ["reviewer"], removed: [], tasks: [], warnings: [] },
  });
  const run = await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "reviewer" });
  assert.match(
    run.text,
    /No saved session file was kept, so resume_agent cannot continue this agent\./,
  );
  assert.match(run.text, /Removed terminals: none\./);
  assert.doesNotMatch(run.text, /resume_agent can continue it/);
});

test("stop_agent: the AbortSignal given to the tool reaches the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "reviewer" }, controller.signal);
  const [, signal] = h.stubs.delegation.callsOf("stop")[0]!;
  assert.equal(signal, controller.signal);
});

test("stop_agent: negative control, a call without a signal passes none to the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "reviewer" });
  const [, signal] = h.stubs.delegation.callsOf("stop")[0]!;
  assert.notEqual(signal, controller.signal);
  assert.equal(signal, undefined);
});

test("stop_agent: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.delegation.fail(
    "stop",
    serviceError({
      code: "not_found",
      message: 'No agent labelled "ghost" exists.',
      action: "Call list_agents to see the labels you own.",
    }),
  );
  const run = await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "ghost" });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    'No agent labelled "ghost" exists.\nAction: Call list_agents to see the labels you own.\n(code: not_found)',
  );
});

test("stop_agent: an invalid agent label fails before the service is called", async () => {
  const h = makeToolContext();
  const run = await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "Bad Label" });
  assert.equal(run.isError, true);
  assert.match(run.text, /`agent`.*"Bad Label"/);
  assert.match(run.text, /valid: lowercase/);
  assert.equal(h.stubs.delegation.calls.length, 0);
});

test("stop_agent: a valid agent label passes the check", async () => {
  const h = makeToolContext();
  const t = registerOne(stopAgent, { ctx: h.ctx });
  assert.equal((await t.run({ agent: "review-auth_2" })).isError, false);
  assert.equal((await t.run({ agent: "a".repeat(33) })).isError, true);
});

test("stop_agent: reports background tasks and how their shutdown went; none, no line", async () => {
  const h = makeToolContext();
  h.stubs.delegation.setResult("stop", {
    ok: true,
    value: {
      ...stopped,
      tasks: [
        { label: "reviewer", count: 10, ids: ["bg1", "bg2"], outcome: "exited" },
        { label: "child-a", count: 1, ids: ["bg7"], outcome: "killed" },
        { label: "child-b", count: 2, ids: ["bg8", "bg9"], outcome: "unconfirmed" },
      ],
    },
  });
  const run = await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "reviewer" });
  assert.match(
    run.text,
    /reviewer held 10 background tasks \(bg1, bg2 \(\+8 more\)\): its process exited without this stop killing it; whether they shut down cleanly is unconfirmed\./,
  );
  assert.match(
    run.text,
    /child-a held 1 background task \(bg7\): its process had to be killed, so they may have been killed without their grace\./,
  );
  assert.match(
    run.text,
    /child-b held 2 background tasks \(bg8, bg9\): it was not confirmed stopped, so they may still be running\./,
  );
  assert.equal((run.details as { tasks: unknown[] }).tasks.length, 3);
  h.stubs.delegation.setResult("stop", { ok: true, value: stopped });
  assert.doesNotMatch(
    (await registerOne(stopAgent, { ctx: h.ctx }).run({ agent: "reviewer" })).text,
    /background task/,
  );
});
