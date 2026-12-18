// The owner root hands the host's realpath to Delegation, so the child's echoed working directory
// is verified (without it the check is silently skipped).

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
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

test("owner root: a tool another source takes over later is reported once at the next agent run", async (t) => {
  const world = rootWorld(t);
  const owner = await world.startOwner();
  await owner.pi.emit("agent_start");
  assert.equal(owner.pi.notifications.length, 0, "negative control: nothing taken over, no notice");
  owner.pi.toolSources.set("list_agents", "npm:late-ext (/ext/late/index.ts)");
  await owner.pi.emit("agent_start");
  const notes = owner.pi.notifications.filter((n) => n.text.includes('"list_agents"'));
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.level, "warning");
  assert.match(notes[0]!.text, /npm:late-ext/);
  assert.match(notes[0]!.text, /tools\.namePrefix/);
  await owner.pi.emit("agent_start");
  assert.equal(
    owner.pi.notifications.filter((n) => n.text.includes('"list_agents"')).length,
    1,
    "the same takeover is not repeated",
  );
  await world.shutdownAll();
});

/** Every file under `dir`, relative, sorted; empty when the directory does not exist. */
function listTree(dir: string, prefix = ""): string[] {
  let entries;
  try {
    entries = readdirSync(join(dir, prefix), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .flatMap((e) =>
      e.isDirectory() ? listTree(dir, join(prefix, e.name)) : [join(prefix, e.name)],
    )
    .sort();
}

async function delegateOnce(
  t: Parameters<typeof rootWorld>[0],
  mode: "shadow" | "scan",
): Promise<string[]> {
  const world = rootWorld(t);
  world.writeSettings({ journal: { mode } });
  world.writeDefinition("relay", {});
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
  );
  assert.equal(out.isError, false, out.text);
  await world.shutdownAll();
  return listTree(join(world.agentDir, "pelegate", "journal"));
}

test("owner and child roots each give their stores a journal notifier: one series each, shadow stats at close (#254)", async (t) => {
  const files = await delegateOnce(t, "shadow");
  assert.equal(
    files.filter((f) => f.endsWith(".seg")).length,
    2,
    `owner and child series: ${files}`,
  );
  assert.ok(
    files.some((f) => f.startsWith("stats/")),
    `the owner side's shadow wrote its counters: ${files}`,
  );
});

test("owner and child roots in scan mode write no journal series and no shadow stats (negative control)", async (t) => {
  const files = await delegateOnce(t, "scan");
  assert.deepEqual(
    files.filter((f) => f.endsWith(".seg") || f.startsWith("stats/")),
    [],
  );
});
