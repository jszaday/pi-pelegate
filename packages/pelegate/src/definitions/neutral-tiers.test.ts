// Model tier words in a `harness: any` definition (#472): Claude Code takes the word, pi gets what
// delegation.piModelTiers says it stands for.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseNeutralFrontmatter } from "../adapters/neutral-frontmatter.ts";
import type { AgentDefinition, Harness, TierChoice } from "../ports/definitions.ts";
import { resolveSettings, serializeSettings, settingsFromSnapshot } from "../settings/resolve.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { composeFrontmatter } from "./agent-definitions.ts";
import { createDefinitionCatalog } from "./catalog.ts";
import { definitionLaunchArgs, piDefinitionProblems } from "./launch-args.ts";
import { MODEL_TIERS, translateNeutral } from "./neutral-definitions.ts";

const agent = (model: string, harness?: "any" | "pi" | "claude"): AgentDefinition => ({
  name: "n",
  path: "/n.md",
  origin: "global",
  body: "",
  frontmatter: { ...(harness ? { harness } : {}), tools: ["read"], model },
});

function translated(model: string, harness: Harness, choice: TierChoice = {}) {
  const result = translateNeutral(agent(model, "any"), harness, "", choice);
  assert.ok("definition" in result, JSON.stringify(result));
  return result.definition;
}

function refusal(model: string, choice: TierChoice = {}): string {
  const result = translateNeutral(agent(model, "any"), "pi", "", choice);
  assert.ok("problems" in result, `expected a refusal of ${model}`);
  return result.problems.join("\n");
}

const TIERS = MODEL_TIERS.map((tier) => `${tier}=prov/${tier}-model`);

test("Claude Code gets the tier word itself, pi the model the setting names", () => {
  for (const tier of MODEL_TIERS) {
    const claude = translated(tier, "claude", { tiers: TIERS });
    assert.equal(claude.frontmatter.model, tier);
    assert.equal(claude.modelTier, undefined);
    const pi = translated(tier, "pi", { tiers: TIERS });
    assert.equal(pi.frontmatter.model, `prov/${tier}-model`);
    assert.equal(pi.modelTier, tier);
  }
  assert.equal(translated("sonnet", "claude").frontmatter.model, "sonnet");
});

test("the last entry of a tier wins, spaces around its parts aside", () => {
  const tiers = ["sonnet=prov/old", " sonnet = prov/new ", "opus=prov/other"];
  assert.equal(translated("sonnet", "pi", { tiers }).frontmatter.model, "prov/new");
});

test("a tier without a usable entry is refused on pi, naming the setting and the word", () => {
  const missing = refusal("sonnet", { tiers: ["opus=prov/x", "sonnet-5=prov/y"] });
  assert.match(
    missing,
    /field model .*"sonnet" is a tier word.*delegation\.piModelTiers has no entry/u,
  );
  assert.match(missing, /Add "sonnet=<provider>\/<model id>".*global \(not project\)/u);
  for (const entry of ["sonnet", "sonnet=", "sonnet=opus", "sonnet=prov/x:high"]) {
    const bad = refusal("sonnet", { tiers: [entry] });
    assert.match(
      bad,
      /delegation\.piModelTiers entry .* is not of the form sonnet=.*Fix it/u,
      entry,
    );
  }
});

test("pi never gets a bare word, also when another model was chosen", () => {
  for (const tiers of [[], ["sonnet=bare"]]) {
    const definition = translated("sonnet", "pi", { tiers, chosen: true });
    assert.equal(definition.frontmatter.model, undefined);
    assert.equal(definition.modelTier, undefined);
  }
  assert.match(refusal("fable", { chosen: true }), /neither a tier word \(haiku, sonnet, opus\)/u);
  assert.match(refusal("sonnet:high", { chosen: true }), /field model/u);
});

test("a kept model stands for its own tier only", () => {
  const kept = { tier: "sonnet", model: "prov/ran" };
  const tiers = ["sonnet=prov/now", "opus=prov/opus"];
  assert.equal(translated("sonnet", "pi", { tiers, kept }).frontmatter.model, "prov/ran");
  assert.equal(translated("sonnet", "pi", { kept }).frontmatter.model, "prov/ran");
  assert.equal(translated("opus", "pi", { tiers, kept }).frontmatter.model, "prov/opus");
  assert.equal(translated("prov/named", "pi", { tiers, kept }).frontmatter.model, "prov/named");
});

test("a model that reads like a tier word keeps its meaning outside harness any", () => {
  for (const harness of [undefined, "pi", "claude"] as const) {
    const definition = agent("sonnet", harness);
    const result = translateNeutral(definition, "pi", "", { tiers: TIERS });
    assert.ok("definition" in result);
    assert.equal(result.definition, definition);
  }
  const full = translated("prov/sonnet", "pi", { tiers: TIERS });
  assert.equal(full.frontmatter.model, "prov/sonnet");
  assert.equal(full.modelTier, undefined);
});

test("list warns about a tier without an entry for pi only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-tiers-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "global"));
  await writeFile(
    join(dir, "global", "a.md"),
    "---\nname: a\nharness: any\nmodel: sonnet\ntools: [read]\n---\n",
  );
  let piModelTiers: string[] = [];
  let overrides = false;
  const catalog = createDefinitionCatalog({
    source: {
      roots: () => ({ builtin: join(dir, "none"), global: join(dir, "global") }),
      resolveSkills: async () => [],
    },
    parseFrontmatter: parseNeutralFrontmatter,
    getSettings: () => ({
      delegation: { ...DEFAULTS.delegation, piModelTiers, allowAgentModelOverrides: overrides },
    }),
  });
  const without = await catalog.list(dir);
  assert.equal(without.warnings.length, 1, without.warnings.join("\n"));
  assert.match(without.warnings[0]!, /piModelTiers.*Launching it on pi will fail\.$/su);
  assert.deepEqual(without.definitions[0]!.runsOn, ["claude"]);
  overrides = true;
  assert.match(
    (await catalog.list(dir)).warnings[0]!,
    /on pi will fail, unless the call names a model\.$/u,
  );
  overrides = false;
  piModelTiers = ["sonnet=prov/x"];
  const withEntry = await catalog.list(dir);
  assert.deepEqual(withEntry.warnings, []);
  assert.deepEqual(withEntry.definitions[0]!.runsOn, ["pi", "claude"]);
});

test("only the user sets the tiers, and the setting reaches a child", () => {
  const project = { delegation: { piModelTiers: ["sonnet=prov/project"] } };
  const resolved = resolveSettings({}, project, true);
  assert.deepEqual(resolved.settings.delegation.piModelTiers, []);
  assert.match(resolved.issues[0]!.message, /piModelTiers.*not project-overridable/u);
  const user = resolveSettings(
    { delegation: { piModelTiers: ["sonnet=prov/user"] } },
    project,
    true,
  );
  const child = settingsFromSnapshot(serializeSettings(user.settings));
  assert.deepEqual(child.settings.delegation.piModelTiers, ["sonnet=prov/user"]);
});

test("an entry that names no tier is reported when the settings load", () => {
  const piModelTiers = ["sonet=prov/x", " opus = prov/y", "haiku"];
  const { settings, issues } = resolveSettings({ delegation: { piModelTiers } }, undefined, false);
  assert.equal(issues.length, 1, JSON.stringify(issues));
  assert.match(issues[0]!.message, /"sonet=prov\/x" is ignored.*haiku, sonnet, opus\. Fix/u);
  assert.deepEqual(settings.delegation.piModelTiers, piModelTiers);
});

test("a tier, the extra tools of both harnesses and plugins live in one definition", () => {
  const definition: AgentDefinition = {
    ...agent("sonnet", "any"),
    frontmatter: {
      harness: "any",
      model: "sonnet",
      tools: ["read"],
      piTools: ["ls"],
      claudeTools: ["WebFetch"],
      plugins: ["helper@market"],
    },
  };
  for (const [harness, model, tools, plugins] of [
    ["pi", "prov/sonnet-model", ["read", "ls"], undefined],
    ["claude", "sonnet", ["Read", "WebFetch"], ["helper@market"]],
  ] as const) {
    const result = translateNeutral(definition, harness, "", { tiers: TIERS });
    assert.ok("definition" in result, JSON.stringify(result));
    const { frontmatter } = result.definition;
    assert.equal(frontmatter.model, model);
    assert.deepEqual(frontmatter.tools, tools);
    assert.deepEqual(frontmatter.plugins, plugins);
    const args = definitionLaunchArgs(result.definition, {});
    assert.equal(args[args.indexOf("--model") + 1], model);
    assert.deepEqual(piDefinitionProblems(result.definition), []);
  }
  // An override that replaces tools keeps the tier and drops what added more: extras and plugins.
  const override = { name: "n", tools: ["read"] };
  const retooled = {
    ...definition,
    frontmatter: composeFrontmatter(definition.frontmatter, override, "n"),
  };
  for (const [harness, model, tools] of [
    ["pi", "prov/sonnet-model", ["read"]],
    ["claude", "sonnet", ["Read"]],
  ] as const) {
    const result = translateNeutral(retooled, harness, "", { tiers: TIERS });
    assert.ok("definition" in result, JSON.stringify(result));
    assert.equal(result.definition.frontmatter.model, model);
    assert.deepEqual(result.definition.frontmatter.tools, tools);
    assert.equal(result.definition.frontmatter.plugins, undefined);
  }
});
