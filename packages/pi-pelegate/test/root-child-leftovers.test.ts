// #58 through the child root's default wiring: the notice is in the child's session before the
// owner's request, built from the environment the launch gave the child.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { PI_LAUNCH_MARKER } from "@jszaday/pelegate/core/launch-args";
import { ADOPT_NOTICE, LEFTOVER_NOTICE_TYPE } from "../src/adapters/pi-bg-leftovers.ts";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

async function delegated(t: Parameters<typeof rootWorld>[0], version: string) {
  const world = rootWorld(t);
  world.productionSessions = true;
  world.writeDefinition("worker", {});
  const pkg = join(world.dir, "pi-bg");
  mkdirSync(join(pkg, "src"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@jszaday/pi-bg", version }));
  let child: RootProcess | undefined;
  world.beforeStart = (process) => {
    if (process.role !== "child") return;
    child = process;
    process.pi.active.push("bg_adopt");
    const all = process.pi.getAllTools.bind(process.pi);
    process.pi.getAllTools = () => [
      ...all(),
      { name: "bg_adopt", sourceInfo: { path: join(pkg, "src", "index.ts") } } as ToolInfo,
    ];
  };
  const owner = await world.startOwner();
  await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "worker", task: "find a haiku" }),
  );
  // pi submits the marker from argv as its first message; the adapter answers with the request.
  const input = { source: "interactive", text: PI_LAUNCH_MARKER };
  const first = (await world.drive(child!.pi.emit("input", input))) as { text: string };
  assert.match(first.text, /find a haiku/);
  return child!.pi.messages.filter((m) => m.customType === LEFTOVER_NOTICE_TYPE);
}

test("#58: a child with pi-bg 0.4.0 has the notice before its first request", async (t) => {
  const notices = await delegated(t, "0.4.0");
  assert.deepEqual(
    notices.map((m) => [m.content, m.options?.triggerTurn]),
    [[ADOPT_NOTICE, false]],
  );
});

test("#58 negative control: a child with pi-bg 0.3.0 gets no notice", async (t) => {
  assert.deepEqual(await delegated(t, "0.3.0"), []);
});
