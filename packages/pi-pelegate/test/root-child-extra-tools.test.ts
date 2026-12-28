// `piTools` (#472) through the composed roots: the owner names them in PELEGATE_EXTRA_TOOLS, and a
// child that starts its first turn without one tells its owner.

import assert from "node:assert/strict";
import test from "node:test";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

test("a child without one of its piTools tells its owner, once, and keeps running", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("ops", {
    harness: "any",
    tools: ["read"],
    piTools: ["todo", "late", "no_such"],
  });
  let child: RootProcess | undefined;
  world.beforeStart = (process) => {
    if (process.role !== "child") return;
    child = process;
    process.pi.toolSources.set("todo", "todo-extension");
  };
  world.script = () => undefined; // the child keeps its assignment open
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "ops", task: "build" }));
  await world.until(() => child !== undefined);
  const notices = () => owner.pi.messageTexts().filter((m) => m.includes("first turn without"));
  const count = () => notices().join().split("first turn without").length - 1;
  // A later message from the child, so that a count is taken after a notice could have arrived.
  const flush = async (mark: string) => {
    await world.drive(child!.pi.callTool("notify_owner", { message: mark }));
    await world.until(() => owner.pi.messageTexts().some((m) => m.includes(mark)));
  };
  assert.equal(child!.env.PELEGATE_EXTRA_TOOLS, "todo,late,no_such");
  await flush("before");
  assert.equal(count(), 0, "nothing before the first turn");
  // Registered after session_start and before the first turn: present, so not reported.
  child!.pi.toolSources.set("late", "slow-extension");
  await child!.pi.emit("agent_start");
  await world.until(() => count() > 0);
  assert.match(notices()[0]!, /without "no_such", which piTools.*Action:/s);
  // A later turn is not judged again, and the notice is not repeated.
  child!.pi.toolSources.delete("todo");
  await child!.pi.emit("agent_start");
  await flush("after");
  assert.equal(count(), 1);
});

test("a notice with no assignment to carry it is sent at a later turn", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("ops", { harness: "any", tools: ["read"], piTools: ["no_such"] });
  let child: RootProcess | undefined;
  world.beforeStart = (process) => {
    if (process.role !== "child") return;
    child = process;
    // A turn before the runtime has started, so with no assignment. The handlers are called in this
    // tick: `emit` would reach a later one only after session_start had run.
    for (const handler of process.pi.handlers.get("agent_start") ?? [])
      void handler({ type: "agent_start" }, process.pi.ctx);
  };
  world.script = () => undefined; // the child keeps its assignment open
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "ops", task: "build" }));
  await world.until(() => (child?.session?.injections.length ?? 0) > 0);
  const count = () => owner.pi.messageTexts().join().split("first turn without").length - 1;
  const flush = async (mark: string) => {
    await world.drive(child!.pi.callTool("notify_owner", { message: mark }));
    await world.until(() => owner.pi.messageTexts().some((m) => m.includes(mark)));
  };
  await flush("before");
  assert.equal(count(), 0, "there was no assignment to carry it");
  await child!.pi.emit("agent_start");
  await world.until(() => count() > 0);
  await child!.pi.emit("agent_start");
  await flush("after");
  assert.equal(count(), 1);
});
