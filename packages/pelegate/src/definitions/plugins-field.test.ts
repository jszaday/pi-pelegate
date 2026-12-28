// The `plugins` field (#68): exact ids, for Claude Code only.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseNeutralFrontmatter } from "../adapters/neutral-frontmatter.ts";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { composeFrontmatter, composeRemovals, validateFrontmatter } from "./agent-definitions.ts";
import { createDefinitionCatalog } from "./catalog.ts";
import { definitionLaunchArgs } from "./launch-args.ts";
import { translateNeutral } from "./neutral-definitions.ts";

const def = (frontmatter: DefinitionFrontmatter): AgentDefinition => ({
  name: "n",
  path: "/n.md",
  origin: "global",
  body: "",
  frontmatter: { name: "n", ...frontmatter },
});

test("plugins takes exact name@marketplace ids, edited by overrides like other lists", () => {
  validateFrontmatter({ name: "n", plugins: ["tool-a@market", "-tool-b@market"] }, "/n.md");
  validateFrontmatter({ name: "n", plugins: [] }, "/n.md");
  const composed = composeFrontmatter(
    { name: "n", plugins: ["a@m", "b@m"] },
    { name: "n", plugins: ["-a@m", "+c@m"] },
    "n",
  );
  assert.deepEqual(composed.plugins, ["b@m", "c@m"]);
  const base = { name: "n", tools: ["read"], plugins: ["a@m"] };
  const replaced = composeFrontmatter(base, { name: "n", plugins: ["c@m"] }, "n");
  assert.deepEqual(replaced.plugins, ["c@m"]);
  // A plain tool list drops the plugins beneath, unless the same file sets its own; edits keep them.
  const over = (override: object) =>
    composeFrontmatter(base, { name: "n", ...override }, "n").plugins;
  assert.equal(over({ tools: ["write"] }), undefined);
  assert.equal(over({ tools: [] }), undefined);
  assert.deepEqual(over({ tools: ["write"], plugins: ["c@m"] }), ["c@m"]);
  assert.deepEqual(over({ tools: ["write"], plugins: ["+c@m"] }), ["c@m"]);
  assert.deepEqual(over({ tools: ["+write"] }), ["a@m"]);
  assert.deepEqual(over({ tools: ["-read"], plugins: ["+c@m"] }), ["a@m", "c@m"]);
});

test("a pi definition with plugins is refused, naming the fix; an empty list is not", () => {
  for (const harness of [undefined, "pi"] as const)
    assert.throws(
      () => definitionLaunchArgs(def({ ...(harness ? { harness } : {}), plugins: ["a@m"] }), {}),
      /field plugins: not supported with harness pi.*Remove plugins.*set harness: claude/,
    );
  definitionLaunchArgs(def({ plugins: [] }), {});
});

test("a neutral definition keeps plugins on Claude Code and drops them on pi", () => {
  const neutral = def({ harness: "any", tools: [], plugins: ["a@m"] });
  for (const [harness, expected] of [
    ["claude", ["a@m"]],
    ["pi", undefined],
  ] as const) {
    const result = translateNeutral(neutral, harness);
    assert.ok("definition" in result);
    assert.deepEqual(result.definition.frontmatter.plugins, expected, harness);
  }
});

test("the listing warns about plugins on a pi definition only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-plugins-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "global"));
  for (const [name, harness] of [
    ["onpi", "pi"],
    ["onclaude", "claude"],
    ["onboth", "any"],
  ])
    await writeFile(
      join(dir, "global", `${name}.md`),
      `---\nname: ${name}\nharness: ${harness}\ntools: [read]\nplugins: [a@m]\n---\n`,
    );
  const catalog = createDefinitionCatalog({
    source: {
      roots: () => ({ builtin: join(dir, "none"), global: join(dir, "global") }),
      resolveSkills: async () => [],
    },
    parseFrontmatter: parseNeutralFrontmatter,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  const { warnings } = await catalog.list(dir);
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0]!, /onpi\.md.*field plugins: not supported with harness pi.*will fail/);
});

const lists = (value: unknown) => value as string[];
const BASE: DefinitionFrontmatter = { name: "n", tools: ["read"], plugins: ["a@m"] };

/** The problems of `override` laid over `base`, run on `harness`; none when it may launch. */
function problems(override: DefinitionFrontmatter, harness: "pi" | "claude", base = BASE): string {
  const result = translateNeutral(def(composeFrontmatter(base, override, "n")), harness);
  return "problems" in result ? result.problems.join("\n") : "";
}

test("a malformed plugins value refuses the launch and leaves the file valid", () => {
  const values: [unknown, RegExp][] = [
    ...["tool-a", "*@market", "tool-a@", "a@b@c", "a@m, b@m", "", "-tool-a", "+tool-a"].map(
      (entry): [unknown, RegExp] => [[entry], /is not a plugin id\. Write name@marketplace/],
    ),
    ["a@m", /must be a list of plugin ids.*Fix or remove it/],
    [3, /must be a list of plugin ids/],
    ["", /must be a list of plugin ids/],
    [null, /must be a list of plugin ids/],
    [[3], /must be a list of plugin ids/],
  ];
  for (const [value, message] of values)
    for (const harness of ["claude", "any"] as const) {
      const override = { name: "n", harness, plugins: lists(value) };
      validateFrontmatter(composeFrontmatter(BASE, override, "n"), "/n.md");
      for (const target of harness === "any" ? (["pi", "claude"] as const) : ([harness] as const))
        assert.match(problems(override, target), message, `${harness} ${JSON.stringify(value)}`);
    }
  // Editing a malformed list beneath does not hide it.
  const bad = { name: "n", plugins: ["tool-a"] };
  assert.match(
    problems({ name: "n", harness: "claude", plugins: ["+c@m"] }, "claude", bad),
    /"tool-a" is not a plugin id/,
  );
});

test("noTools drops the plugins and extra tools beneath, on either harness", () => {
  const base = { ...BASE, harness: "any" as const, piTools: ["ls"], claudeTools: ["WebFetch"] };
  for (const harness of ["pi", "claude"] as const) {
    const override = { name: "n", harness, noTools: true };
    const composed = composeFrontmatter(base, override, "n");
    for (const field of ["plugins", "piTools", "claudeTools"] as const)
      assert.equal(composed[field], undefined, field);
    assert.equal(problems(override, harness, base), "", harness);
  }
  const own = composeFrontmatter(base, { name: "n", noTools: true, plugins: ["+c@m"] }, "n");
  assert.deepEqual(own.plugins, ["c@m"]);
  assert.deepEqual(composeFrontmatter(base, { name: "n", noTools: false }, "n").plugins, ["a@m"]);
});

test("an override with a malformed plugins value does not leave the definition beneath to run", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-plugins-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [root, plugins] of [
    ["global", "[a@m]"],
    ["project", "[bad]"],
  ]) {
    await mkdir(join(dir, root!));
    await writeFile(
      join(dir, root!, "n.md"),
      `---\nname: n\nharness: claude\nplugins: ${plugins}\n---\n`,
    );
  }
  const catalog = createDefinitionCatalog({
    source: {
      roots: () => ({
        builtin: join(dir, "none"),
        global: join(dir, "global"),
        project: join(dir, "project"),
      }),
      resolveSkills: async () => [],
    },
    parseFrontmatter: parseNeutralFrontmatter,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  const { definitions } = await catalog.list(dir);
  assert.deepEqual(definitions[0]!.frontmatter.plugins, ["bad"]);
  assert.ok("problems" in translateNeutral(definitions[0]!, "claude"));
});

test("-name in plugins refuses the launch when it removes nothing", () => {
  const run = (harness: "claude" | "any", ...overrides: DefinitionFrontmatter[]) => {
    let composed = def({ ...BASE, harness });
    for (const override of overrides)
      composed = {
        ...composed,
        frontmatter: composeFrontmatter(composed.frontmatter, override, "n"),
        removals: composeRemovals(composed, override),
      };
    const result = translateNeutral(composed, "claude");
    return "problems" in result ? result.problems.join("\n") : "";
  };
  const drop = (name: string) => ({ name: "n", plugins: [`-${name}`] });
  for (const harness of ["claude", "any"] as const) {
    assert.match(run(harness, drop("b@m")), /field plugins.*"-b@m" removes nothing.*plugin on/);
    assert.equal(run(harness, drop("a@m")), "");
    // What an earlier layer already removed, itself or with its tools, may be removed again.
    assert.equal(run(harness, drop("a@m"), drop("a@m")), "");
    for (const replacing of [{ tools: ["read"] }, { noTools: true }, { plugins: ["c@m"] }]) {
      const after = run(harness, { name: "n", ...replacing }, drop("a@m"));
      if ("plugins" in replacing) assert.match(after, /removes nothing/);
      else if (harness === "claude" || !("noTools" in replacing)) assert.equal(after, "");
    }
  }
});
