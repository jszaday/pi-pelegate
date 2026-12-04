// The owner root hands the host's realpath to Delegation, so the child's echoed working directory
// is verified (without it the check is silently skipped).

import assert from "node:assert/strict";
import test from "node:test";
import { rootWorld, type RootWorld } from "./support/root-world.ts";

type Realpath = (path: string) => Promise<string | undefined>;

/** Makes every deps() the world builds carry `realpath` on its launch host. */
function withRealpath(world: RootWorld, realpath: Realpath): void {
  const original = world.deps.bind(world);
  world.deps = (...args) => {
    const deps = original(...args);
    return { ...deps, host: { ...deps.host, realpath } };
  };
}

test("owner root: the host's realpath reaches Delegation and a wrong echoed directory fails startup", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", {});
  const asked: string[] = [];
  withRealpath(world, async (path) => {
    asked.push(path);
    return "/not/where/the/child/runs";
  });
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
  );
  assert.ok(asked.includes(world.workDir), `realpath was asked about the cwd: ${asked}`);
  assert.equal(out.isError, true, "the mismatch fails the delegation");
  assert.match(out.text, /wrong working directory/);
  await world.shutdownAll();
});

test("owner root: a host whose realpath agrees with the child lets startup pass (negative control)", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", {});
  const asked: string[] = [];
  withRealpath(world, async (path) => {
    asked.push(path);
    return (await import("node:fs/promises")).realpath(path);
  });
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
  );
  assert.ok(asked.includes(world.workDir));
  assert.equal(out.isError, false, out.text);
  await world.shutdownAll();
});
