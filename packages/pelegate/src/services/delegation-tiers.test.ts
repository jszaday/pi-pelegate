// Model tier words at launch and resume (#472): the model given in the call still wins, the launch
// result and the stored state show what the word stood for, and a resume keeps it.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  definition,
  expectFailure,
  expectOk,
  newWorld,
  OWNER_SESSION_ID,
  SCOPE_ID,
  settingsWith,
} from "../../test/support/delegation-world.ts";
import { definitionLaunchArgs } from "../definitions/launch-args.ts";
import type { AgentState } from "../ports/records.ts";
import { AgentStateSchema } from "../store/schemas.ts";
import { Value } from "typebox/value";

async function tierWorld(t: Parameters<typeof newWorld>[0], piModelTiers: string[]) {
  const settings = settingsWith({
    delegation: { allowAgentModelOverrides: true, piModelTiers },
  });
  const world = await newWorld(t, { settings });
  world.catalog.defs.set(
    "any",
    definition("any", { harness: "any", tools: ["read"], model: "sonnet" }),
  );
  // The arguments of the real pi launch, so that the model is the one the child would get.
  const plan = world.catalog.plan.bind(world.catalog);
  world.catalog.plan = async (def, options) => ({
    ...(await plan(def, options)),
    args: definitionLaunchArgs(def, options.model === undefined ? {} : { model: options.model }),
  });
  const modelArg = () => {
    const argv = world.runs.at(-1)!.argv;
    const at = argv.lastIndexOf("--model");
    return at < 0 ? undefined : argv[at + 1];
  };
  const delegate = (model?: string) =>
    world.svc.delegate({
      definition: "any",
      task: "work",
      label: "a",
      ...(model === undefined ? {} : { model }),
    });
  const mailbox = () => world.w.store.locate(SCOPE_ID, "a");
  const state = () => world.w.store.readState(mailbox())!;
  const setTiers = (entries: string[]) => {
    world.deps.settings.delegation.piModelTiers = entries;
  };
  /** Lets the launched agent finish with a result, ends its terminal and resumes its session. */
  const resume = async (change: Partial<AgentState> = {}) => {
    const { runId, piSessionId, activeRequestId } = state();
    world.sessions.add({ sessionId: piSessionId });
    world.w.store.writeState(mailbox(), {
      ...state(),
      ...change,
      lifecycle: "settled",
      completedRequestId: activeRequestId!,
    });
    await world.w.store.append(mailbox(), "result", {
      version: 1,
      kind: "result",
      id: world.w.ids.uuid(),
      runId,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: "a",
      createdAt: 1,
      requestId: activeRequestId!,
      piSessionId,
      outcome: "completed",
      text: "done",
      completedAt: 1,
    });
    world.w.hc.exit((await world.pelegateTerminals()).at(-1)!.address);
    return world.svc.resume({ session: piSessionId, task: "more" });
  };
  return { world, delegate, state, modelArg, setTiers, resume };
}

test("a tier launches, is reported and is stored as the model it stands for", async (t) => {
  const { delegate, state, modelArg } = await tierWorld(t, ["sonnet=prov/first"]);
  const started = expectOk(await delegate());
  assert.equal(modelArg(), "prov/first");
  assert.equal(started.model, "prov/first");
  assert.equal(started.modelSource, "definition");
  assert.equal(state().model, "prov/first");
  assert.equal(state().modelTier, "sonnet");
  assert.ok(Value.Check(AgentStateSchema, state()));
});

test("a tier without an entry starts nothing", async (t) => {
  const { world, delegate } = await tierWorld(t, []);
  const failure = expectFailure(await delegate(), "launch_failed");
  assert.match(failure.message, /"sonnet".*delegation\.piModelTiers/su);
  assert.equal(world.runs.length, 0);
});

test("a model in the call wins and needs no entry for the definition's tier", async (t) => {
  for (const tiers of [[], ["sonnet=prov/first"]]) {
    const { delegate, state, modelArg, resume } = await tierWorld(t, tiers);
    const started = expectOk(await delegate("sonnet"));
    // The call's model is not a tier: it goes to pi as given.
    assert.equal(modelArg(), "sonnet");
    assert.equal(started.modelSource, "override");
    assert.equal(state().modelTier, undefined);
    assert.equal(expectOk(await resume({ model: "sonnet" })).model, "sonnet");
    assert.equal(modelArg(), "sonnet");
  }
});

test("resume keeps the model the agent ran, whatever the setting says now", async (t) => {
  for (const later of [["sonnet=prov/second"], []]) {
    const { delegate, state, modelArg, setTiers, resume } = await tierWorld(t, [
      "sonnet=prov/first",
    ]);
    expectOk(await delegate());
    setTiers(later);
    for (let round = 0; round < 2; round++) {
      const resumed = expectOk(await resume());
      assert.equal(modelArg(), "prov/first");
      assert.equal(resumed.model, "prov/first");
      assert.equal(state().model, "prov/first");
      assert.equal(state().modelTier, "sonnet");
    }
  }
});

test("resume follows a definition edited to another tier or to a full name", async (t) => {
  for (const [edited, expected, tier] of [
    ["opus", "prov/big", "opus"],
    ["prov/named", "prov/named", undefined],
  ] as const) {
    const { world, delegate, state, modelArg, resume } = await tierWorld(t, [
      "sonnet=prov/first",
      "opus=prov/big",
    ]);
    expectOk(await delegate());
    world.catalog.defs.set(
      "any",
      definition("any", { harness: "any", tools: ["read"], model: edited }),
    );
    expectOk(await resume());
    assert.equal(modelArg(), expected);
    assert.equal(state().modelTier, tier);
  }
});
