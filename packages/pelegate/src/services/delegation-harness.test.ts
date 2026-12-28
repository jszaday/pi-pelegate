// Choosing the harness of a `harness: any` definition (#472): definition, then call, then
// delegation.defaultHarness; the stored harness on resume; and limits that do not depend on it.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
import {
  definition,
  expectFailure,
  expectOk,
  newWorld,
  PI_PATH,
  SCOPE_ID,
  settingsWith,
} from "../../test/support/delegation-world.ts";
import { childIdentity } from "../../test/support/service-harness.ts";
import { asLeaf } from "../definitions/agent-definitions.ts";
import type { AgentDefinition, Harness } from "../ports/definitions.ts";
import { AgentStateSchema } from "../store/schemas.ts";
import { tolerant } from "../store/tolerant.ts";
import { Delegation } from "./delegation.ts";

type Fields = AgentDefinition["frontmatter"];
type Options = NonNullable<Parameters<typeof newWorld>[1]>;

const CLAUDE_PATH = "/opt/claude/bin/claude";
const SESSION = "11111111-1111-4111-8111-111111111111";

async function harnessWorld(t: Parameters<typeof newWorld>[0], options: Options = {}) {
  const world = await newWorld(t, options);
  world.commands.set("claude", CLAUDE_PATH);
  world.svc = new Delegation({
    ...world.deps,
    asLeaf,
    claudeRuntime: { nodePath: "/opt/node", mainPath: "/opt/pelegate/src/cli/main.ts" },
  });
  world.child = "ready";
  const add = (name: string, fields: Fields) =>
    world.catalog.defs.set(name, definition(name, fields));
  add("any", { harness: "any", tools: ["read"] });
  add("pi", { harness: "pi" });
  add("unset", {});
  add("claude", { harness: "claude" });
  const delegate = (name: string, harness?: Harness, label?: string) =>
    world.svc.delegate({
      definition: name,
      task: "work",
      ...(harness === undefined ? {} : { harness }),
      ...(label === undefined ? {} : { label }),
    });
  const state = (label: string) => world.w.store.readState(world.w.store.locate(SCOPE_ID, label))!;
  return { world, add, delegate, state };
}

const executable = (path: string | undefined) => (path === CLAUDE_PATH ? "claude" : "pi");

test("the definition limits the harness, then the call chooses, then the setting", async (t) => {
  for (const setting of ["pi", "claude"] as const) {
    const { world, delegate, state } = await harnessWorld(t, {
      settings: settingsWith({ delegation: { defaultHarness: setting } }),
    });
    const cases: [string, Harness | undefined, Harness][] = [
      ["any", undefined, setting],
      ["any", "pi", "pi"],
      ["any", "claude", "claude"],
      ["pi", undefined, "pi"],
      ["pi", "pi", "pi"],
      ["unset", undefined, "pi"],
      ["claude", undefined, "claude"],
      ["claude", "claude", "claude"],
    ];
    for (const [index, [name, call, expected]] of cases.entries()) {
      const label = `a${index}`;
      const started = expectOk(await delegate(name, call, label));
      const what = `${name}, call ${call}, setting ${setting}`;
      assert.equal(started.harness, expected, what);
      assert.equal(executable(world.runs.at(-1)!.argv[3]), expected, what);
      assert.equal(state(label).childHarness, expected === "claude" ? "claude" : undefined, what);
    }
    const launched = world.runs.length;
    for (const [name, call] of [
      ["pi", "claude"],
      ["unset", "claude"],
      ["claude", "pi"],
    ] as const) {
      const failure = expectFailure(await delegate(name, call), "not_allowed");
      assert.match(failure.message, /runs only on/, name);
      assert.match(failure.action, /harness: any/, name);
    }
    assert.equal(world.runs.length, launched);
  }
});

test("the owner's harness is not a source", async (t) => {
  // A child of either harness gets the same settings copy and no harness in its identity.
  const { delegate } = await harnessWorld(t, {
    identity: childIdentity({}, { allowedDefinitions: ["any"] }),
  });
  assert.equal(expectOk(await delegate("any")).harness, "pi");
});

test("a pi launch writes a state an older build reads; a Claude one is read tolerantly", async (t) => {
  const { delegate, state } = await harnessWorld(t);
  expectOk(await delegate("any", "pi", "p"));
  expectOk(await delegate("any", "claude", "c"));
  assert.equal("childHarness" in state("p"), false);
  const { childHarness: _childHarness, ...known } = AgentStateSchema.properties;
  const older = { ...AgentStateSchema, properties: known };
  assert.equal(Value.Check(older, state("p")), true);
  assert.equal(Value.Check(older, state("c")), false, "negative control: the field is new");
  assert.equal(Value.Check(tolerant(older), state("c")), true);
});

const LIMITS: Record<string, Fields> = {
  open: { tools: ["read"], agents: ["writer"] },
  none: { tools: [], agents: ["writer"] },
  removed: { tools: ["read"], excludeTools: ["delegate_agent"], agents: ["writer"] },
  // The decision comes before the extra tools are added, which would otherwise make it "yes".
  extras: { tools: [], piTools: ["ls"], claudeTools: ["WebFetch"], agents: ["writer"] },
};

test("depth and the agents a child may start are the same on both harnesses", async (t) => {
  for (const maxAgentDepth of [1, 3]) {
    for (const [name, fields] of Object.entries(LIMITS)) {
      const { world, add, delegate } = await harnessWorld(t, {
        settings: settingsWith({ delegation: { maxAgentDepth } }),
      });
      add(name, { harness: "any", ...fields });
      const limits = async (harness: Harness) => {
        expectOk(await delegate(name, harness, harness));
        const record = world.w.store.readBootstrap(world.w.store.locate(SCOPE_ID, harness))!;
        return { depth: record.depth, allowedDefinitions: record.allowedDefinitions };
      };
      const expected = {
        depth: 1,
        allowedDefinitions: name === "open" && maxAgentDepth > 1 ? ["writer"] : [],
      };
      assert.deepEqual(await limits("pi"), expected, `${name} on pi at ${maxAgentDepth}`);
      assert.deepEqual(await limits("claude"), expected, `${name} on claude at ${maxAgentDepth}`);
    }
  }
});

test("a delegated child starts grandchildren on either harness within its limits", async (t) => {
  for (const harness of ["pi", "claude"] as const)
    for (const [maxAgentDepth, expected] of [
      [2, []],
      [4, ["any"]],
    ] as const) {
      const { world, add, delegate } = await harnessWorld(t, {
        identity: childIdentity({}, { allowedDefinitions: ["any"] }),
        settings: settingsWith({ delegation: { maxAgentDepth } }),
      });
      add("any", { harness: "any", tools: ["read"], agents: ["any"] });
      expectFailure(await delegate("unset", harness), "not_allowed");
      assert.equal(expectOk(await delegate("any", harness, "g")).harness, harness);
      const record = world.w.store.readBootstrap(world.w.store.locate(SCOPE_ID, "g"))!;
      assert.deepEqual(record.allowedDefinitions, expected, `${harness} at ${maxAgentDepth}`);
    }
});

async function resumable(t: Parameters<typeof newWorld>[0], options: Options, name: string) {
  const fixture = await harnessWorld(t, options);
  fixture.world.sessions.add({ sessionId: SESSION });
  await fixture.world.seed({
    label: "old",
    definition: name,
    lifecycle: "settled",
    terminal: "none",
    sessionId: SESSION,
  });
  const resume = () => fixture.world.svc.resume({ session: SESSION, task: "more" });
  return { ...fixture, resume };
}

test("resume keeps the stored harness whatever the setting says now", async (t) => {
  const { world, resume } = await resumable(
    t,
    { settings: settingsWith({ delegation: { defaultHarness: "claude" } }) },
    "any",
  );
  assert.equal(expectOk(await resume()).harness, "pi");
  assert.equal(world.runs[0]!.argv[3], PI_PATH);
});

test("resume is refused when the definition no longer allows the stored harness", async (t) => {
  const { world, add, resume } = await resumable(t, {}, "any");
  add("any", { harness: "claude" });
  const failure = expectFailure(await resume(), "launch_failed");
  assert.match(failure.message, /ran on pi, but its definition any now runs only on Claude Code/);
  assert.match(failure.action, /Start a fresh agent/);
  assert.equal(world.runs.length, 0);
});

test("a Claude Code child is refused by every ref, with no pi session to find", async (t) => {
  const { world, delegate, state } = await harnessWorld(t);
  expectOk(await delegate("any", "claude", "cc"));
  const id = state("cc").piSessionId;
  const launched = world.runs.length;
  // Also when the definition has since been narrowed to pi.
  world.catalog.defs.set("any", definition("any", { harness: "pi" }));
  for (const session of ["result:cc#1", id, `/home/u/.claude/projects/w/${id}.jsonl`]) {
    const failure = expectFailure(
      await world.svc.resume({ session, task: "more" }),
      "launch_failed",
    );
    assert.match(failure.message, /"cc" ran on Claude Code.*not supported yet/, session);
    assert.match(failure.action, /Start a fresh agent/);
  }
  assert.equal(world.runs.length, launched);
  // Negative control: another session id is still looked up.
  expectFailure(await world.svc.resume({ session: SESSION, task: "more" }), "not_found");
});

test("a Claude Code child started by 0.5.0, which stored no harness, is refused as one", async (t) => {
  const { world, delegate, state } = await harnessWorld(t);
  expectOk(await delegate("any", "claude", "cc"));
  const mailbox = world.w.store.locate(SCOPE_ID, "cc");
  const { childHarness: _harness, ...legacy } = state("cc");
  rmSync(join(mailbox, "state.json"));
  world.w.store.writeState(mailbox, legacy);
  assert.equal(state("cc").childHarness, undefined);
  // Negative control: with none of Claude Code's files the ref is looked up as a pi session.
  expectFailure(await world.svc.resume({ session: "result:cc#1", task: "more" }), "not_found");
  writeFileSync(join(mailbox, "claude-tools-listed"), "");
  const failure = expectFailure(
    await world.svc.resume({ session: "result:cc#1", task: "more" }),
    "launch_failed",
  );
  assert.match(failure.message, /"cc" ran on Claude Code.*not supported yet/);
  assert.match(failure.action, /Start a fresh agent/);
});
