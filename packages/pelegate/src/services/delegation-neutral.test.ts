// `harness: any` through delegate and resume: translated before any limit, with the limits of the
// equivalent pi definition (#472).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  definition,
  expectFailure,
  expectOk,
  newWorld,
  PI_PATH,
  SCOPE_ID,
  settingsWith,
  type DelegationWorld,
} from "../../test/support/delegation-world.ts";
import { childIdentity } from "../../test/support/service-harness.ts";
import { asLeaf, composeRemovals } from "../definitions/agent-definitions.ts";
import type { AgentDefinition } from "../ports/definitions.ts";
import { Delegation } from "./delegation.ts";

type Fields = AgentDefinition["frontmatter"];

async function neutralWorld(
  t: Parameters<typeof newWorld>[0],
  options: Parameters<typeof newWorld>[1] = {},
) {
  const world = await newWorld(t, options);
  // What reaches the launch plan: never `any`.
  const plan = world.catalog.plan.bind(world.catalog);
  world.catalog.plan = (planned, request) => {
    assert.notEqual(planned.frontmatter.harness, "any");
    return plan(planned, request);
  };
  // The real leaf rule, which the translation must run before.
  world.svc = new Delegation({ ...world.deps, asLeaf });
  world.child = "ready";
  return world;
}

/** What limits the child: its depth and the definitions it may start. */
function limits(world: DelegationWorld, label: string) {
  const record = world.w.store.readBootstrap(world.w.store.locate(SCOPE_ID, label))!;
  return { depth: record.depth, allowedDefinitions: record.allowedDefinitions };
}

const delegate = (world: DelegationWorld, name: string) =>
  world.svc.delegate({ definition: name, task: "work", label: name });

const CASES: Record<string, Fields> = {
  open: { tools: ["read"], agents: ["writer"] },
  none: { tools: [], agents: ["writer"] },
  excluded: { tools: ["read"], excludeTools: ["delegate_agent"], agents: ["writer"] },
};

test("a neutral definition launches pi with the limits of the equivalent pi definition", async (t) => {
  for (const maxAgentDepth of [1, 3]) {
    for (const [name, fields] of Object.entries(CASES)) {
      const world = await neutralWorld(t, {
        settings: settingsWith({ delegation: { maxAgentDepth } }),
      });
      world.catalog.defs.set("pi", definition("pi", { harness: "pi", ...fields }));
      world.catalog.defs.set("any", definition("any", { harness: "any", ...fields }));
      expectOk(await delegate(world, "pi"));
      expectOk(await delegate(world, "any"));
      assert.deepEqual(limits(world, "any"), limits(world, "pi"), `${name} at ${maxAgentDepth}`);
      assert.equal(world.runs[1]!.argv[3], PI_PATH);
      assert.equal(world.catalog.plans.length, 2);
    }
  }
});

test("an override's -delegate_agent edit leaves a neutral child nothing to start", async (t) => {
  const world = await neutralWorld(t);
  const fields: Fields = { harness: "any", tools: ["read"], agents: ["writer"] };
  const base = definition("any", fields);
  world.catalog.defs.set("any", {
    ...base,
    removals: composeRemovals(base, { name: "any", tools: ["-delegate_agent"] }),
  });
  world.catalog.defs.set("kept", definition("kept", fields));
  expectOk(await delegate(world, "any"));
  expectOk(await delegate(world, "kept"));
  assert.deepEqual(limits(world, "any").allowedDefinitions, []);
  assert.deepEqual(limits(world, "kept").allowedDefinitions, ["writer"]);
});

test("a definition that breaks a rule starts nothing, also at the depth limit", async (t) => {
  for (const maxAgentDepth of [1, 3]) {
    const world = await neutralWorld(t, {
      settings: settingsWith({ delegation: { maxAgentDepth } }),
    });
    // The leaf rule would drop this entry and leave an acceptable `tools: []`.
    world.catalog.defs.set(
      "any",
      definition("any", { harness: "any", tools: ["+delegate_agent"], agents: ["writer"] }),
    );
    const failure = expectFailure(await delegate(world, "any"), "launch_failed");
    assert.match(failure.message, /Agent any cannot be launched: .*need a list beneath/s);
    assert.match(failure.action, /Fix the definition/);
    assert.equal(world.runs.length, 0);
    assert.equal(world.catalog.plans.length, 0);
  }
});

test("a delegated caller's depth and start list apply before the translation", async (t) => {
  const world = await neutralWorld(t, { identity: childIdentity({}, { allowedDefinitions: [] }) });
  world.catalog.defs.set("any", definition("any", { harness: "any" }));
  expectFailure(await delegate(world, "any"), "not_allowed");
});

test("resume translates the definition as it is now", async (t) => {
  const world = await neutralWorld(t);
  const session = "11111111-1111-4111-8111-111111111111";
  world.sessions.add({ sessionId: session });
  await world.seed({
    label: "old",
    definition: "any",
    lifecycle: "settled",
    terminal: "none",
    sessionId: session,
  });
  const resume = () => world.svc.resume({ session, task: "more" });
  world.catalog.defs.set("any", definition("any", { harness: "any", tools: ["ls"] }));
  const failure = expectFailure(await resume(), "launch_failed");
  assert.match(failure.message, /"ls" is not a shared tool name/);
  assert.equal(world.runs.length, 0);
  world.catalog.defs.set(
    "any",
    definition("any", { harness: "any", tools: ["read"], agents: ["writer"] }),
  );
  expectOk(await resume());
  assert.equal(world.runs[0]!.argv[3], PI_PATH);
  assert.deepEqual(limits(world, "old").allowedDefinitions, ["writer"]);
});
