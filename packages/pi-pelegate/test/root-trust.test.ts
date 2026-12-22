// Project trust through both composition roots: what an untrusted repository puts under `.pi` (settings
// and agent definitions) must not reach a session or a child it starts. The adapters' own tests pass a
// trust callback by hand; these check that the roots pass on pi's answer.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

const projectAgents = (dir: string) => join(dir, ".pi", "pelegate", "agents");

for (const trusted of [false, true])
  test(`a project's settings and definitions ${trusted ? "load when pi trusts it (control)" : "do not load when pi does not trust it"}, in the owner and in a child`, async (t) => {
    const world = rootWorld(t);
    world.projectTrusted = trusted;
    world.writeSettings({ delegation: { allowAgentCwdOverride: true } });
    world.writeDefinition("mid", { agents: ["planted"] });
    world.writeDefinition("planted", {}, "", projectAgents(world.workDir));
    writeFileSync(
      join(world.workDir, ".pi", "settings.json"),
      JSON.stringify({ pelegate: { peers: { enabled: false } } }),
    );
    // Trust is about the session's own project: another directory is never vouched for.
    const elsewhere = join(world.dir, "elsewhere");
    mkdirSync(elsewhere);
    world.writeDefinition("stranger", {}, "", projectAgents(elsewhere));

    const owner = await world.startOwner();
    assert.equal(owner.pi.active.includes("list_peers"), !trusted, "the project's peers.enabled");

    const delegate = (from: RootProcess, definition: string, extra: object = {}) =>
      world.drive(from.pi.callTool("delegate_agent", { definition, task: "go", ...extra }));
    const fromOwner = await delegate(owner, "planted", { label: "direct" });
    assert.equal(fromOwner.isError, !trusted, `owner: ${fromOwner.text}`);
    const outside = await delegate(owner, "stranger", { cwd: elsewhere });
    assert.equal(outside.isError, true, `another directory: ${outside.text}`);

    const mid = await delegate(owner, "mid");
    assert.equal(mid.isError, false, mid.text);
    const fromChild = await delegate(world.child("mid"), "planted", { label: "nested" });
    assert.equal(fromChild.isError, !trusted, `child: ${fromChild.text}`);
    for (const refused of [outside, ...(trusted ? [] : [fromOwner, fromChild])])
      assert.match(refused.text, /No enabled agent definition/, "unknown, not refused otherwise");
  });
