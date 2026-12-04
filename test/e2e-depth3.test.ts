// End to end in one process: the owner root delegates, each child root delegates once more, and
// the innermost child (depth 3) answers with a haiku. Every result bubbles up one level at a time
// (each child relays what its own child reported), and the owner's session receives the haiku.
// The hc process spawn is faked by the root world; everything else is the production wiring.

import assert from "node:assert/strict";
import test from "node:test";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

const HAIKU = "Old pond, still water / a frog leaps into the deep / the sound of the splash";

test("a haiku written at depth 3 reaches the root owner through every level", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["relay", "poet"] });
  world.writeDefinition("poet", {});

  const delegated: string[] = [];
  world.script = async (child: RootProcess, text: string) => {
    if (child.depth >= 3) {
      child.reply(HAIKU);
      return;
    }
    const definition = child.depth === 2 ? "poet" : "relay";
    const out = await child.pi.callTool("delegate_agent", { definition, task: `level ${text}` });
    assert.equal(out.isError, false, out.text);
    delegated.push(`${child.label}->${definition}`);
    // The turn ends. A result that arrived during the tool call was steered into this turn, as pi
    // does for a notice while streaming; otherwise the model waits and its result is held back.
    const early = steered.get(child);
    child.reply(early === undefined ? "waiting for my agent" : `relayed: ${early}`);
  };
  // pi starts a turn for a notice on an idle session and steers it into a running one.
  const steered = new Map<RootProcess, string>();
  world.onNotice = (proc, content) => {
    if (proc.role !== "child") return;
    if (proc.pi.idle) proc.reply(`relayed: ${content}`);
    else steered.set(proc, content);
  };

  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "find me a haiku" }),
  );
  assert.equal(out.isError, false, out.text);

  await world.until(() => owner.pi.messageTexts().some((m) => m.includes(HAIKU)));
  assert.deepEqual(world.failures, []);
  const depths = world.processes.filter((p) => p.role === "child").map((p) => p.depth);
  assert.deepEqual(depths, [1, 2, 3]);
  assert.equal(delegated.length, 2);
  const results = owner.pi.messages.filter((m) => m.customType === "pelegate-result");
  assert.equal(results.length, 1, "the owner is told once, with the final answer");
  assert.ok(String(results[0]!.content).includes(HAIKU));
  // The intermediate "waiting" settles were held, not reported as results.
  assert.ok(!owner.pi.messageTexts().some((m) => m.includes("waiting for my agent")));
  // Each level passes its model on as provider/id, as pi's --model spells it (D1).
  for (const call of world.hc.callsTo("terminal.run").slice(1)) {
    const argv = call.params.argv as string[];
    assert.equal(argv[argv.indexOf("--model") + 1], "test/model", argv.join(" "));
  }
  for (const p of world.processes)
    assert.deepEqual(p.logger.at("error"), [], `${p.label ?? "owner"} logged errors`);
});
