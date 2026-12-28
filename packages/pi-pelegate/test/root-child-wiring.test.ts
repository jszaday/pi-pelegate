// The child root's safeguards, each of which lives in a service with its own tests and does nothing
// unless child-root.ts connects it: the production session adapter with its launch marker (#367), the
// retirement gate on delegation (#51), the depth and the allowed definitions read from the launch record
// (R19) and the model check (D5).

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PI_LAUNCH_MARKER } from "@jszaday/pelegate/core/launch-args";
import { rootWorld } from "./support/root-world.ts";

test("a child on the production session adapter takes its request as pi's first turn, and may not delegate once its context is retired", async (t) => {
  const world = rootWorld(t);
  world.productionSessions = true;
  world.writeDefinition("relay", { agents: ["poet"] });
  world.writeDefinition("poet", {});
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "find a haiku" }),
  );
  assert.equal(out.isError, false, out.text);

  // pi submits the marker from argv as its first message; the adapter answers with the request.
  const { pi } = world.child("relay");
  const input = { source: "interactive", text: PI_LAUNCH_MARKER };
  const first = (await world.drive(pi.emit("input", input))) as { action: string; text: string };
  assert.equal(first.action, "transform", "the marker never reaches the model");
  assert.match(first.text, /find a haiku/);
  await pi.emit("before_agent_start", { messageType: "user", prompt: first.text });
  await pi.emit("agent_start");
  await world.settle();
  assert.deepEqual(pi.userMessages, [], "the request is not sent a second time");

  const delegate = (label: string) =>
    world.drive(pi.callTool("delegate_agent", { definition: "poet", task: "go", label }));
  const before = await delegate("early");
  assert.equal(before.isError, false, `control: allowed before retirement: ${before.text}`);
  const compact = { reason: "threshold", willRetry: false };
  assert.deepEqual(await pi.emit("session_before_compact", compact), { cancel: true });
  const after = await delegate("late");
  assert.equal(after.isError, true, "a retired child starts no agents");
  assert.match(after.text, /retired after context pressure/);
  assert.ok(!world.processes.some((p) => p.label === "late"));
});

test("a child's owner tools follow the depth in its launch record, not PELEGATE_DEPTH", async (t) => {
  const world = rootWorld(t);
  world.writeSettings({ delegation: { maxAgentDepth: 2 } });
  world.writeDefinition("relay", { agents: ["relay"] });
  const owner = await world.startOwner();
  await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go", label: "mid" }),
  );
  const mid = world.child("mid");
  assert.ok(mid.pi.tools.has("delegate_agent"), "control: depth 1 of 2 may delegate");

  // The next child is at the limit, but its environment claims depth 1.
  const run = world.hc.run;
  world.hc.run = (params, signal) =>
    run({ ...params, env: { ...params.env, PELEGATE_DEPTH: "1" } }, signal);
  const out = await world.drive(
    mid.pi.callTool("delegate_agent", { definition: "relay", task: "go", label: "leaf" }),
  );
  assert.equal(out.isError, true, "the disagreement also refuses the start");
  const leaf = world.child("leaf");
  assert.equal(leaf.env.PELEGATE_DEPTH, "1");
  assert.ok(leaf.pi.tools.has("notify_owner"), "control: its child tools were registered");
  assert.ok(!leaf.pi.tools.has("delegate_agent"), "a child at the limit has no owner tools");
});

test("a pi child whose environment claims a lower depth starts nothing above its recorded depth", async (t) => {
  const world = rootWorld(t);
  world.writeSettings({ delegation: { maxAgentDepth: 3 } });
  world.writeDefinition("relay", { agents: ["relay"] });
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }));
  const first = world.child("relay");
  const run = world.hc.run;
  const depths: (string | undefined)[] = [];
  world.hc.run = (params, signal) => {
    depths.push(params.env.PELEGATE_DEPTH);
    return run({ ...params, env: { ...params.env, PELEGATE_DEPTH: "0" } }, signal);
  };
  const task = { definition: "relay", task: "go", label: "low" };
  await world.drive(first.pi.callTool("delegate_agent", task));
  const low = world.child("low");
  assert.ok(low.pi.tools.has("delegate_agent"), "control: depth 2 of 3 registers the tool");
  // The disagreement refused this child's start, so it starts nothing, at the claimed depth or any.
  const out = await world.drive(low.pi.callTool("delegate_agent", { ...task, label: "next" }));
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, /PELEGATE_DEPTH says 0 but the owner's bootstrap says 2/);
  assert.deepEqual(depths, ["2"]);
});

/** Launches every child with these variables in place of what its owner set. */
function launchWithEnv(world: ReturnType<typeof rootWorld>, env: Record<string, string>): void {
  const run = world.hc.run;
  world.hc.run = (params, signal) => run({ ...params, env: { ...params.env, ...env } }, signal);
}

test("a pi child may start what its launch record allows, not what PELEGATE_ALLOWED_DEFINITIONS says", async (t) => {
  const cases = [
    { name: "environment wider", env: "poet,scribe", agents: ["poet"] },
    { name: "environment empty", env: "", agents: ["poet"] },
    { name: "record empty", env: "poet,scribe", agents: [] },
  ];
  for (const { name, env, agents } of cases) {
    const world = rootWorld(t);
    for (const plain of ["poet", "scribe"]) world.writeDefinition(plain, {});
    world.writeDefinition("relay", { agents });
    const owner = await world.startOwner();
    launchWithEnv(world, { PELEGATE_ALLOWED_DEFINITIONS: env });
    const task = { definition: "relay", task: "go", label: "relay" };
    const out = await world.drive(owner.pi.callTool("delegate_agent", task));
    assert.equal(out.isError, false, `${name}: ${out.text}`);
    const { pi } = world.child("relay");
    const listed = await world.drive(pi.callTool("list_agents", {}));
    for (const definition of ["poet", "scribe"]) {
      const allowed = agents.includes(definition);
      const started = await world.drive(pi.callTool("delegate_agent", { definition, task: "go" }));
      assert.equal(started.isError, !allowed, `${name}, ${definition}: ${started.text}`);
      if (!allowed) assert.match(started.text, /may only delegate to/, name);
      assert.equal(listed.text.includes(`- ${definition} (`), allowed, `${name}: ${listed.text}`);
      assert.equal(
        world.processes.some((p) => p.label?.startsWith(definition)),
        allowed,
        name,
      );
    }
  }
});

test("a definition name with a comma allows that one definition, not its parts", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("poet", {});
  world.writeDefinition("relay", { agents: ["poet,scribe"] });
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }));
  const { pi } = world.child("relay");
  const out = await world.drive(pi.callTool("delegate_agent", { definition: "poet", task: "go" }));
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, /may only delegate to: poet,scribe;/);
  world.writeDefinition("poet,scribe", {});
  const named = { definition: "poet,scribe", task: "go", label: "both" };
  const started = await world.drive(pi.callTool("delegate_agent", named));
  assert.equal(started.isError, false, started.text);
  assert.equal(world.child("both").env.PELEGATE_DEFINITION, "poet,scribe");
});

test("a pi child whose launch record no longer allows a definition may not resume its agent", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["poet"] });
  world.writeDefinition("poet", {});
  world.script = (child) => {
    if (child.label === "kid") child.reply("a haiku");
  };
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }));
  const relay = world.child("relay");
  const task = { definition: "poet", task: "write", label: "kid" };
  const out = await world.drive(relay.pi.callTool("delegate_agent", task));
  assert.equal(out.isError, false, out.text);
  relay.reply("waiting for my agent");
  await world.until(() => relay.pi.messageTexts().some((m) => m.includes("a haiku")));
  const kid = world.child("kid");
  const dir = join(world.agentDir, "sessions", "work");
  mkdirSync(dir, { recursive: true });
  const header = { type: "session", version: 3, id: kid.sessionId, cwd: world.workDir };
  writeFileSync(join(dir, `1_${kid.sessionId}.jsonl`), `${JSON.stringify(header)}\n`);

  // The owner starts the same pi session again after the definition lost its agents.
  const launches: string[][] = [];
  const run = world.hc.run;
  world.hc.run = (params, signal) => {
    launches.push(params.argv);
    return run(params, signal);
  };
  await kid.pi.shutdown();
  const record = join(relay.env.PELEGATE_MAILBOX!, "bootstrap.json");
  const bootstrap = JSON.parse(readFileSync(record, "utf8")) as Record<string, unknown>;
  writeFileSync(record, JSON.stringify({ ...bootstrap, allowedDefinitions: [] }));
  const again = await world.reload(relay);
  const resume = { session: "result:kid#1", task: "another" };
  const refused = await world.drive(again.pi.callTool("resume_agent", resume));
  assert.equal(refused.isError, true, refused.text);
  assert.match(refused.text, /may only start: \(nothing\).*"kid" runs "poet"/s);
  assert.deepEqual(launches, []);
});

test("a child that pi started on another model takes no request and says so on both sides", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", {});
  world.beforeStart = (process) => {
    if (process.session) process.session.modelInfo = { id: "test/cheaper" };
  };
  let injected = 0;
  world.script = () => void (injected += 1);
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
  );
  assert.equal(out.isError, true, "the owner's call fails");
  assert.match(out.text, /test\/model.*test\/cheaper/);
  assert.equal(injected, 0, "nothing ran on the wrong model");
  const shown = world.child("relay").pi.notifications.filter((n) => n.level === "error");
  assert.equal(shown.length, 1, "the child's own terminal shows why it is idle");
  assert.match(shown[0]!.text, /test\/model.*test\/cheaper/);
});

for (const [cause, spoil] of [
  [
    /PELEGATE_DEPTH says 0/,
    (world: ReturnType<typeof rootWorld>) => {
      const run = world.hc.run;
      world.hc.run = (params, signal) =>
        run({ ...params, env: { ...params.env, PELEGATE_DEPTH: "0" } }, signal);
    },
  ],
  [
    /test\/cheaper/,
    (world: ReturnType<typeof rootWorld>) => {
      world.beforeStart = (process) => {
        if (process.session) process.session.modelInfo = { id: "test/cheaper" };
      };
    },
  ],
] as const)
  test(`a pi child refused at startup (${cause.source}) has no tool that starts agents`, async (t) => {
    const world = rootWorld(t);
    world.writeDefinition("relay", { agents: ["poet"] });
    world.writeDefinition("poet", {});
    const owner = await world.startOwner();
    spoil(world);
    const out = await world.drive(
      owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
    );
    assert.equal(out.isError, true, out.text);
    const { pi } = world.child("relay");
    const active = pi.getActiveTools();
    assert.ok(active.includes("notify_owner"), "control: its child tools stay");
    assert.ok(active.includes("stop_agent"), "control: the tools that start nothing stay");
    assert.ok(!active.includes("delegate_agent"), active.join());
    assert.ok(!active.includes("resume_agent"), active.join());

    // Something else may activate them again.
    for (const [name, params] of [
      ["delegate_agent", { definition: "poet", task: "go" }],
      ["resume_agent", { session: "result:poet#1", task: "go" }],
    ] as const) {
      const refused = await world.drive(pi.callTool(name, params));
      assert.equal(refused.isError, true, refused.text);
      assert.match(refused.text, /refused this agent's startup/);
      assert.match(refused.text, cause);
    }
    assert.ok(!world.processes.some((p) => p.label?.startsWith("poet")));
  });

test("a /reload that starts well gives a refused pi child its starting tools back", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["poet"] });
  world.writeDefinition("poet", {});
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }));
  const relay = world.child("relay");
  assert.ok(relay.pi.getActiveTools().includes("delegate_agent"), "control: started well");
  const record = join(relay.env.PELEGATE_MAILBOX!, "bootstrap.json");
  const good = readFileSync(record, "utf8");
  writeFileSync(record, JSON.stringify({ ...JSON.parse(good), depth: 2 }));
  const refused = await world.reload(relay);
  assert.ok(!refused.pi.getActiveTools().includes("delegate_agent"));
  assert.ok(!refused.pi.getActiveTools().includes("resume_agent"));

  writeFileSync(record, good);
  const again = await world.reload(refused);
  assert.ok(again.pi.getActiveTools().includes("delegate_agent"));
  assert.ok(again.pi.getActiveTools().includes("resume_agent"));
  const task = { definition: "poet", task: "go", label: "kid" };
  const out = await world.drive(again.pi.callTool("delegate_agent", task));
  assert.equal(out.isError, false, out.text);
});

test("a pi child whose definition excludes delegate_agent gets no agents to start", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["poet"], excludeTools: ["delegate_agent"] });
  world.writeDefinition("poet", {});
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
  );
  assert.equal(out.isError, false, out.text);
  const relay = world.child("relay");
  assert.equal(relay.env.PELEGATE_ALLOWED_DEFINITIONS, "");
  const record = join(relay.env.PELEGATE_MAILBOX!, "bootstrap.json");
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")).allowedDefinitions, []);
});
