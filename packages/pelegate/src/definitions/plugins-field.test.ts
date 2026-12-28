// The `plugins` field (#68): exact ids, for Claude Code only.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseNeutralFrontmatter } from "../adapters/neutral-frontmatter.ts";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { composeFrontmatter, validateFrontmatter } from "./agent-definitions.ts";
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
  for (const bad of ["tool-a", "*@market", "tool-a@", "a@b@c", "a@m, b@m"])
    assert.throws(
      () => validateFrontmatter({ name: "n", plugins: [bad] }, "/n.md"),
      /field plugins: .* is not a plugin id\. Write name@marketplace/,
      bad,
    );
  const composed = composeFrontmatter(
    { name: "n", plugins: ["a@m", "b@m"] },
    { name: "n", plugins: ["-a@m", "+c@m"] },
    "n",
  );
  assert.deepEqual(composed.plugins, ["b@m", "c@m"]);
  const base = { name: "n", tools: ["read"], plugins: ["a@m"] };
  const replaced = composeFrontmatter(base, { name: "n", plugins: ["c@m"] }, "n");
  assert.deepEqual(replaced.plugins, ["c@m"]);
  // Replacing tools drops the extra tools beneath, not the plugins.
  const retooled = composeFrontmatter(base, { name: "n", tools: ["write"] }, "n");
  assert.deepEqual(retooled.plugins, ["a@m"]);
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
