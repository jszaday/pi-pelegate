// Registry parity (design section 5): what each composition root registers with pi equals the
// registries, and the registries list every tool and command module that exists. The expected
// names are discovered from the tool, child-tool and command modules themselves, so a registry
// line that is dropped (or a module never added to a registry) fails here.
//
// Settings keys in docs/settings.md are enforced by src/settings/settings.test.ts ("docs/settings.md
// is up to date with the schema"), which compares the whole generated document; not repeated here.
// Docs that mention tool names are checked by the docs stream's own test.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { CHILD_TOOLS } from "@jszaday/pelegate/child-tools/registry";
import { allToolNames } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js";
import { PELEGATE_TOOLS, PI_PROVIDED_TOOLS } from "@jszaday/pelegate/definitions/pi-tool-removals";
import { COMMANDS } from "../src/commands/registry.ts";
import { KINDS } from "@jszaday/pelegate/kinds/registry";
import type { KindName } from "@jszaday/pelegate/ports/records";
import { COMMON_TOOLS } from "@jszaday/pelegate/tools/common-registry";
import { TOOLS } from "@jszaday/pelegate/tools/registry";
import { rootWorld } from "./support/root-world.ts";

/** Peers are top-level only: a child root never registers these. */
const PEER_TOOLS = ["list_peers", "message_peer"];

/** Every KindName in the ports, checked for exhaustiveness by the compiler. */
const KIND_NAMES = {
  request: true,
  steer: true,
  interrupt: true,
  reply: true,
  ask: true,
  ownerMessage: true,
  approvalRequest: true,
  approvalAnswer: true,
  result: true,
  peerMessage: true,
} satisfies Record<KindName, true>;

/** Names of the defs exported by the non-test modules of `<package>/src/<dir>` (registry excluded). */
async function discover(
  pkg: "pelegate" | "pi-pelegate",
  dir: string,
  marker: "execute" | "run",
): Promise<string[]> {
  const root = new URL(`../../${pkg}/src/${dir}/`, import.meta.url);
  const names: string[] = [];
  for (const file of readdirSync(root).sort()) {
    if (
      !file.endsWith(".ts") ||
      file.endsWith(".test.ts") ||
      file === "registry.ts" ||
      file === "common-registry.ts"
    )
      continue;
    const mod = (await import(new URL(file, root).href)) as Record<string, unknown>;
    for (const value of Object.values(mod)) {
      const def = value as { name?: unknown } & Record<string, unknown>;
      if (def && typeof def === "object" && typeof def.name === "string" && marker in def)
        names.push(def.name);
    }
  }
  return names.sort();
}

function assertCovers(actual: readonly string[], expected: readonly string[], what: string): void {
  const registered = new Set(actual);
  assert.equal(registered.size, actual.length, `${what}: names are unique`);
  for (const name of actual) assert.ok(expected.includes(name), `${what}: "${name}" has no module`);
  const missing = expected.filter((n) => !registered.has(n));
  assert.deepEqual(missing, [], `${what}: modules missing from the registry`);
}

test("registries list every tool, child tool and command module", async () => {
  assertCovers(
    [...TOOLS, ...COMMON_TOOLS].map((t) => t.name),
    await discover("pelegate", "tools", "execute"),
    "tools/registry.ts",
  );
  assertCovers(
    CHILD_TOOLS.map((t) => t.name),
    await discover("pelegate", "child-tools", "execute"),
    "child-tools/registry.ts",
  );
  assertCovers(
    COMMANDS.map((c) => c.name),
    await discover("pi-pelegate", "commands", "run"),
    "commands/registry.ts",
  );
});

test("the tool names that removals are judged against match pi and the registries", () => {
  assert.deepEqual(
    [...PELEGATE_TOOLS].sort(),
    [...TOOLS, ...COMMON_TOOLS, ...CHILD_TOOLS].map((tool) => tool.name).sort(),
  );
  const missing = [...allToolNames].filter((name) => !PI_PROVIDED_TOOLS.includes(name));
  assert.deepEqual(missing, [], "pi built-ins missing from definitions/pi-tool-removals.ts");
});

test("every kind has a contract with a delivery policy", () => {
  const registered = new Set(KINDS.map((k) => k.name));
  assert.equal(registered.size, KINDS.length, "kind names are unique");
  for (const k of KINDS) {
    assert.ok(k.name in KIND_NAMES, `${k.name} is not a KindName`);
    assert.ok(k.delivery, `${k.name} has no delivery policy`);
    assert.equal(typeof k.delivery.recipient, "string", `${k.name}: delivery.recipient`);
    assert.equal(typeof k.delivery.wake, "boolean", `${k.name}: delivery.wake`);
  }
  const missing = (Object.keys(KIND_NAMES) as KindName[]).filter((n) => !registered.has(n));
  assert.deepEqual(missing, [], "kinds without a contract in kinds/registry.ts");
});

test("each root registers exactly its registries with pi", async (t) => {
  const world = rootWorld(t);
  // At depth 2 a child is at the limit: it may not delegate, so it gets only the child tools.
  world.writeSettings({ delegation: { maxAgentDepth: 2 } });
  world.writeDefinition("relay", { agents: ["poet"] });
  world.writeDefinition("poet", {});
  world.script = async (child) => {
    if (child.depth === 1) {
      const out = await child.pi.callTool("delegate_agent", { definition: "poet", task: "go" });
      assert.equal(out.isError, false, out.text);
    }
  };
  const owner = await world.startOwner();
  const ownerTools = TOOLS.map((d) => d.name);
  const commonTools = COMMON_TOOLS.map((d) => d.name);
  const childTools = CHILD_TOOLS.map((d) => d.name);
  const commands = COMMANDS.map((c) => c.name);
  assert.deepEqual([...owner.pi.tools.keys()], [...ownerTools, ...commonTools], "owner root tools");
  assert.deepEqual([...owner.pi.commands.keys()], commands, "owner root commands");

  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
  );
  assert.equal(out.isError, false, out.text);
  await world.until(() => world.processes.some((p) => p.depth === 2 && p.pi.tools.size > 0));
  const mid = world.child("relay");
  const leaf = world.child("poet");
  assert.equal(mid.depth, 1);
  const childOwnerTools = ownerTools.filter((n) => !PEER_TOOLS.includes(n));
  assert.ok(
    PEER_TOOLS.every((n) => ownerTools.includes(n)),
    "the owner root registers peer tools",
  );
  assert.deepEqual(
    [...mid.pi.tools.keys()],
    [...childTools, ...commonTools, ...childOwnerTools],
    "child below max: owner tools without the peer tools",
  );
  assert.deepEqual([...mid.pi.commands.keys()], commands, "child commands");
  assert.deepEqual(commonTools, ["whoami"]);
  for (const [who, pi] of [
    ["owner", owner.pi],
    ["delegating child", mid.pi],
    ["leaf child", leaf.pi],
  ] as const)
    assert.ok(pi.tools.has("whoami"), `${who} registers whoami`);
  // Negative control: a leaf's own tool list without the common registry would lack whoami.
  assert.equal(childTools.includes("whoami"), false);
  assert.equal(leaf.depth, 2);
  assert.deepEqual(
    [...leaf.pi.tools.keys()],
    [...childTools, ...commonTools],
    "child at max depth: child tools and common tools only",
  );
  assert.deepEqual(world.failures, []);
});

test("tools.namePrefix renames every tool a root registers", async (t) => {
  const world = rootWorld(t);
  world.writeSettings({ tools: { namePrefix: "pg_" } });
  const owner = await world.startOwner();
  assert.deepEqual(
    [...owner.pi.tools.keys()],
    [...TOOLS, ...COMMON_TOOLS].map((d) => `pg_${d.name}`),
  );
});
