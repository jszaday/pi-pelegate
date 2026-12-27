// #58 through the child root's default wiring: the notice comes with the child's first run, built
// from the environment the launch gave the child.

import assert from "node:assert/strict";
import test from "node:test";
import { PI_LAUNCH_MARKER } from "@jszaday/pelegate/core/launch-args";
import { ADOPT_NOTICE, STOP_ONLY_NOTICE } from "../src/adapters/pi-bg-leftovers.ts";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

async function firstRun(t: Parameters<typeof rootWorld>[0], piBg: boolean, adopt: boolean) {
  const world = rootWorld(t);
  world.productionSessions = true;
  world.writeDefinition("worker", {});
  let child: RootProcess | undefined;
  world.beforeStart = (process) => {
    if (process.role !== "child") return;
    child = process;
    if (adopt) process.pi.active.push("bg_adopt");
    if (piBg)
      process.pi.events.on("pi-bg:query", (q) => {
        (q as { reply?: unknown }).reply = { v: 1, running: [] };
      });
  };
  const owner = await world.startOwner();
  await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "worker", task: "find a haiku" }),
  );
  // pi submits the marker from argv as its first message; the adapter answers with the request.
  const input = { source: "interactive", text: PI_LAUNCH_MARKER };
  const first = (await world.drive(child!.pi.emit("input", input))) as { text: string };
  assert.match(first.text, /find a haiku/);
  const answer = await world.drive(
    child!.pi.emit("before_agent_start", { messageType: "user", prompt: first.text }),
  );
  return (answer as { message?: { content: string } } | undefined)?.message?.content;
}

test("#58: a child with pi-bg and bg_adopt has the notice on its first run", async (t) => {
  assert.equal(await firstRun(t, true, true), ADOPT_NOTICE);
});

test("#58: a child with pi-bg and no bg_adopt is told without it", async (t) => {
  assert.equal(await firstRun(t, true, false), STOP_ONLY_NOTICE);
});

test("#58 negative control: a child without pi-bg gets no notice", async (t) => {
  assert.equal(await firstRun(t, false, true), undefined);
});
