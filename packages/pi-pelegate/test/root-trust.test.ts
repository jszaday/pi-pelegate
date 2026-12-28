// Project trust through both composition roots: what an untrusted repository puts under `.pi` (settings
// and agent definitions) must not reach a session or a child it starts. The adapters' own tests pass a
// trust callback by hand; these check that the roots pass on pi's answer.

import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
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
    // The owner's decision reaches every level, not only the first.
    world.writeDefinition("top", { agents: ["mid"] });
    await delegate(owner, "top");
    const below = await delegate(world.child("top"), "mid", { label: "below" });
    assert.equal(below.isError, false, below.text);
    const deep = await delegate(world.child("below"), "planted", { label: "deep" });
    assert.equal(deep.isError, !trusted, `grandchild: ${deep.text}`);
    for (const child of world.processes.filter((p) => p.role === "child")) {
      assert.equal(child.pi.ctx.isProjectTrusted(), trusted, `${child.label}: trust`);
      assert.equal(child.argv.includes("--approve"), trusted, `${child.label}: --approve`);
      assert.equal(child.argv.includes("--no-approve"), !trusted, `${child.label}: --no-approve`);
    }
    for (const refused of [outside, ...(trusted ? [] : [fromOwner, fromChild, deep])])
      assert.match(refused.text, /No enabled agent definition/, "unknown, not refused otherwise");
  });

const flags = (argv: readonly string[]) =>
  argv.filter((a) => a === "--approve" || a === "--no-approve");

// pi answers "trusted" without asking where the only project files are under .pi/pelegate.
for (const [how, saved, settings, loads] of [
  ["nobody said anything", undefined, undefined, false],
  ["the user saved a yes", true, undefined, true],
  ["defaultProjectTrust is always", undefined, { defaultProjectTrust: "always" }, true],
] as const)
  test(`a folder with only .pi/pelegate, where ${how}: ${loads ? "loaded" : "not loaded, and said so"}`, async (t) => {
    const world = rootWorld(t);
    world.projectTrusted = true; // pi's own answer for such a folder
    world.writeDefinition("mid", { agents: ["planted"] });
    world.writeDefinition("planted", {}, "", projectAgents(world.workDir));
    if (settings !== undefined)
      writeFileSync(join(world.agentDir, "settings.json"), JSON.stringify(settings));
    if (saved !== undefined)
      writeFileSync(
        join(world.agentDir, "trust.json"),
        JSON.stringify({ [realpathSync(world.workDir)]: saved }),
      );
    const owner = await world.startOwner();
    const said = owner.pi.notifications.filter((n) => n.text.includes("was not loaded"));
    assert.equal(said.length, loads ? 0 : 1);
    const listed = await world.drive(owner.pi.callTool("list_agents", {}));
    assert.equal(listed.text.includes("was not loaded"), !loads, listed.text);
    const direct = await world.drive(
      owner.pi.callTool("delegate_agent", { definition: "planted", task: "go", label: "direct" }),
    );
    assert.equal(direct.isError, !loads, direct.text);
    assert.equal(direct.text.includes("definition: from this project"), loads, direct.text);
    await world.drive(owner.pi.callTool("delegate_agent", { definition: "mid", task: "go" }));
    assert.deepEqual(flags(world.child("mid").argv), [loads ? "--approve" : "--no-approve"]);
  });

test("an owner that refused its project does not hand a saved yes to a folder below it", async (t) => {
  for (const refused of [true, false]) {
    const world = rootWorld(t);
    world.projectTrusted = !refused;
    const below = join(world.workDir, "below");
    mkdirSync(below);
    writeFileSync(
      join(world.agentDir, "trust.json"),
      JSON.stringify({ [realpathSync(below)]: true }),
    );
    world.writeSettings({ delegation: { allowAgentCwdOverride: true } });
    world.writeDefinition("mid", {});
    const owner = await world.startOwner();
    await world.drive(
      owner.pi.callTool("delegate_agent", { definition: "mid", task: "go", cwd: below }),
    );
    assert.deepEqual(flags(world.child("mid").argv), [refused ? "--no-approve" : "--approve"]);
  }
});
