// Delegated Claude child: which owner tools it is offered and what they allow for its own agents.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openChildWake, type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { ChildRuntime } from "../src/services/child-runtime.ts";
import { fail } from "../src/services/shared/outcome.ts";
import { OWNER_SESSION_ID, serviceWorld } from "./support/service-harness.ts";
import {
  type Options,
  scenarioWake,
  harness,
  heldBy,
  ownerToolsOf,
  answer,
  scans,
} from "./support/claude-child-delegation.ts";

function scenarios(wake: OpenChildWake): void {
  const held = heldBy(wake);

  test("F11 the bootstrap, not the environment, decides the owner tools", async (t) => {
    const limit = serviceWorld();
    const max = limit.settings.delegation.maxAgentDepth;
    limit.cleanup();
    const cases: [string, Options, boolean][] = [
      ["below the limit", { depth: max - 1 }, true],
      ["at the limit", { depth: max }, false],
      ["at the limit, environment lower", { depth: max, envDepth: "1" }, false],
      ["below the limit, environment higher", { depth: 1, envDepth: String(max) }, true],
      ["no bootstrap record", { noBootstrap: true }, false],
    ];
    for (const [name, options, served] of cases) {
      const h = await harness(t, wake, options);
      await h.start();
      assert.equal(h.tool("delegate_agent") !== undefined, served, name);
      assert.ok(h.tool("notify_owner"), name);
      assert.equal(h.tool("list_peers"), undefined, name);
    }
  });

  test("F12 delegate_agent refuses a definition that is not allowed", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    let reply: { text: string; isError: boolean } | undefined;
    void h
      .tool("delegate_agent")!
      .call({ definition: "scout", task: "look", label: "no" })
      .then((r) => (reply = r));
    await h.until(() => reply !== undefined, "the refusal");
    assert.equal(reply!.isError, true);
    assert.match(reply!.text, /may only delegate to: generalist/);
    assert.equal(h.runs.length, 0);
  });

  test("F14 approving a grandchild's held call passes it up and never grants it here", async (t) => {
    const { h, a } = await held(t);
    const asked = {
      ...h.kidEnvelope(a),
      kind: "approvalRequest" as const,
      toolName: "bash",
      args: { command: "ls" },
      expiresAt: h.w.clock.now() + 600_000,
    };
    await h.store.append(a.mailbox, "approvalRequest", asked);
    h.store.writeState(a.mailbox, {
      ...h.store.readState(a.mailbox)!,
      pendingApproval: { id: asked.id, tool: "bash", expiresAt: asked.expiresAt },
    });
    await h.taken(a, asked.id);
    await h.rewake();
    let reply: { text: string; isError: boolean } | undefined;
    void h
      .tool("answer_tool_call")!
      .call({ agent: "kid-a", decision: "approve", approvalId: asked.id })
      .then((r) => (reply = r));
    const up = () => h.store.list(h.mailbox, ["approvalRequest"]);
    await h.until(() => up().length > 0 || reply !== undefined, "the call is passed up");
    assert.equal(up().length, 1, reply?.text);
    const passed = up()[0]!.record;
    assert.equal(passed.kind === "approvalRequest" && passed.onBehalfOf?.agent, "kid-a");
    assert.equal(h.store.list(a.mailbox, ["approvalAnswer"]).length, 0, "nothing granted yet");
    await h.store.append(h.mailbox, "approvalAnswer", {
      ...h.envelope(),
      kind: "approvalAnswer",
      requestId: h.requestId,
      approvalId: passed.id,
      decision: "deny",
      reason: "no",
      decidedBy: OWNER_SESSION_ID,
    });
    await h.until(() => reply !== undefined, "the answer");
    assert.equal(reply!.isError, true, reply!.text);
    assert.equal(h.store.list(a.mailbox, ["approvalAnswer"]).length, 0);
  });

  test("R3 a child whose startup is refused, or not done, cannot delegate", async (t) => {
    const limit = serviceWorld();
    const max = limit.settings.delegation.maxAgentDepth;
    limit.cleanup();
    for (const [options, wait, said] of [
      [
        { envDepth: String(max) },
        true,
        /refused this agent's startup.*PELEGATE_DEPTH.*ask the owner/s,
      ],
      [{}, false, /has not finished starting.*Action:/],
    ] as const) {
      const h = await harness(t, wake, options);
      await h.start({ wait });
      let reply: { text: string; isError: boolean } | undefined;
      void h
        .tool("delegate_agent")!
        .call({ definition: "generalist", task: "x", label: "no" })
        .then((r) => (reply = r));
      await h.until(() => reply !== undefined, "the refusal");
      assert.equal(reply!.isError, true);
      assert.match(reply!.text, said);
      assert.equal(h.runs.length, 0);
      await h.server().child.started;
    }
  });
}

scenarios(scenarioWake);

test("offer: a child with no definitions and no agents gets no owner tools, but the owner side runs", async (t) => {
  const h = await harness(t, openChildWake, { allowed: [] });
  await h.begin();
  assert.deepEqual(ownerToolsOf(h), []);
  assert.ok(h.tool("notify_owner"));
  assert.ok(h.server().notifier !== undefined, "the owner side was built");
});

test("offer: a child that lost its definitions keeps the tools for its agents and gets their reports", async (t) => {
  const h = await harness(t, openChildWake);
  await h.begin();
  const a = await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  await h.server().child.close();
  const release = h.store.claim(h.mailbox);
  h.store.writeBootstrap(h.mailbox, {
    ...h.store.readBootstrap(h.mailbox)!,
    allowedDefinitions: [],
  });
  release();
  await h.start();
  assert.deepEqual(ownerToolsOf(h), ["delegate_agent", "list_agents"]);
  await h.taken(a, await h.report(a, "REPORT-A"));
  assert.equal((await h.rewake()).code, 2);
  await h.stop("final");
  h.verdict("final");
});

test("resume_agent refuses an agent whose definition the bootstrap does not allow, whatever the environment says", async (t) => {
  for (const allowed of [["generalist"], []]) {
    const h = await harness(t, openChildWake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.stop("waiting on kid-a");
    await h.taken(a, await h.report(a, "REPORT-A"));
    const id = h.store.readState(a.mailbox)!.piSessionId;
    const sessions = join(h.ctx.agentDir, "sessions", "work");
    mkdirSync(sessions, { recursive: true });
    const header = { type: "session", version: 3, id, cwd: "/work" };
    writeFileSync(join(sessions, `1_${id}.jsonl`), `${JSON.stringify(header)}\n`);
    await h.server().child.close();
    const release = h.store.claim(h.mailbox);
    h.store.writeBootstrap(h.mailbox, {
      ...h.store.readBootstrap(h.mailbox)!,
      allowedDefinitions: allowed,
    });
    release();
    await h.start();
    const reply = await answer(h, "resume_agent", { session: "result:kid-a#1", task: "more" });
    const may = allowed.length > 0;
    assert.equal(reply.isError, !may, reply.text);
    if (!may) assert.match(reply.text, /may only start: \(nothing\).*"kid-a" runs "generalist"/s);
    assert.equal(h.runs.length, may ? 2 : 1);
  }
});

test("offer: a child whose startup was refused cannot use the tools, and the cause is quoted", async (t) => {
  const h = await harness(t, openChildWake);
  const release = h.store.claim(h.mailbox);
  h.store.writeBootstrap(h.mailbox, {
    ...h.store.readBootstrap(h.mailbox)!,
    childSessionId: "another-session",
  });
  release();
  await h.start();
  const reply = await h.tool("list_agents")!.call({});
  assert.equal(reply.isError, true);
  assert.match(reply.text, /refused this agent's startup.* Cause: ".*"$/);
});

test("the bootstrap, not PELEGATE_ALLOWED_DEFINITIONS, decides what may be delegated to", async (t) => {
  const h = await harness(t, openChildWake, { envAllowed: "generalist,other-thing" });
  const agents = join(h.ctx.agentDir, "pelegate", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, "other-thing.md"),
    "---\nname: other-thing\ndescription: d\n---\nlook\n",
  );
  await h.begin();
  const refused = await answer(h, "delegate_agent", {
    definition: "other-thing",
    task: "look",
    label: "no",
  });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /may only delegate to: generalist/);
  assert.equal(h.runs.length, 0);
  assert.doesNotMatch((await answer(h, "list_agents", {})).text, /other-thing/);
});

test("delegate_agent goes through the runtime's delegation gate", async (t) => {
  t.mock.method(ChildRuntime.prototype, "gateDelegation", () => ({
    delegate: async () => fail("retired", "this agent is retired", "hand off"),
  }));
  const h = await harness(t, openChildWake);
  await h.begin();
  const reply = await answer(h, "delegate_agent", {
    definition: "generalist",
    task: "x",
    label: "x",
  });
  assert.equal(reply.isError, true);
  assert.match(reply.text, /this agent is retired/);
  assert.equal(h.runs.length, 0);
});

test("a withdrawn run grant is passed on to the agents below", async (t) => {
  const revoked: string[] = [];
  const h = await harness(t, openChildWake, {
    wrapOwner: (owner) => ({
      ...owner,
      revokeBelow: async (tool) => {
        revoked.push(tool);
        return [];
      },
    }),
  });
  await h.begin();
  await h.store.append(h.mailbox, "approvalAnswer", {
    ...h.envelope(),
    kind: "approvalAnswer",
    requestId: h.requestId,
    decision: "revoke",
    toolName: "bash",
    decidedBy: "owner",
  });
  await scans(h, 2);
  assert.deepEqual(revoked, ["bash"]);
});

// After a failed start or a dead server the owner record says "left", so while the session lives only
// this parent terminal keeps another session from stopping its agents as orphans (recovery.ts).
test("an agent of the child is launched with the child's own terminal as its parent", async (t) => {
  const h = await harness(t, openChildWake);
  await h.begin();
  const a = await h.delegate("kid-a");
  assert.notEqual(h.ctx.terminalId, undefined);
  assert.equal(a.run.parent, h.ctx.terminalId);
});
