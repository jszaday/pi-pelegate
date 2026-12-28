// `harness: any` definitions read from files (#472): the warnings of the listing, and the arguments
// of the translated definition.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseNeutralFrontmatter } from "../adapters/neutral-frontmatter.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { definitionDelegationEnabled } from "./agent-definitions.ts";
import { createDefinitionCatalog } from "./catalog.ts";
import { translateNeutral } from "./neutral-definitions.ts";

async function catalogOf(
  t: TestContext,
  global: Record<string, string>,
  project: Record<string, string> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-neutral-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [root, files] of [
    ["global", global],
    ["project", project],
  ] as const) {
    await mkdir(join(dir, root), { recursive: true });
    for (const [name, fields] of Object.entries(files))
      await writeFile(join(dir, root, `${name}.md`), `---\nname: ${name}\n${fields}\n---\n`);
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
    requiredTools: (d) => (definitionDelegationEnabled(d) ? ["delegate_agent"] : []),
    tempRoot: join(dir, "tmp"),
  });
  return { catalog, listing: () => catalog.list(dir), dir };
}

test("list gives each broken rule of a neutral definition once, and keeps the definition", async (t) => {
  const fx = await catalogOf(t, {
    bad: "harness: any\ntools: [read, bash]\nexcludeTools: [Bash]\nnoTools: true\nagents: [bad]",
    wild: 'harness: any\ntools: []\napprovalTools: ["*"]',
  });
  const { warnings, definitions } = await fx.listing();
  assert.deepEqual(definitions.map((d) => d.name).sort(), ["bad", "wild"]);
  const of = (name: string) => warnings.filter((w) => w.includes(`${name}.md`));
  assert.equal(of("wild").length, 1, of("wild").join("\n"));
  assert.match(of("wild")[0]!, /harness any, on pi.*Name the tools instead.*will fail/s);
  // One for noTools, one for Bash; nothing from the pi check, which would name Bash again.
  assert.equal(of("bad").length, 2, of("bad").join("\n"));
  for (const warning of of("bad")) assert.match(warning, /harness any, on pi/);
});

test("list is silent about a neutral definition that meets the rules", async (t) => {
  const fx = await catalogOf(t, {
    ok: "harness: any\ntools: [read, bash]\nexcludeTools: [delegate_agent]\nagents: [ok]",
  });
  assert.deepEqual((await fx.listing()).warnings, []);
});

test("a project override that breaks a rule warns and still narrows what is beneath it", async (t) => {
  const fx = await catalogOf(
    t,
    { a: "harness: any\ntools: [read, bash]" },
    { a: "tools: [-bash, -Write]" },
  );
  const { warnings, definitions } = await fx.listing();
  assert.deepEqual(definitions[0]!.frontmatter.tools, ["read"]);
  assert.match(warnings.join("\n"), /"Write" is not a shared tool name/);
});

test("a translated definition gets the arguments of the equivalent pi definition", async (t) => {
  const fields =
    "model: anthropic/claude-sonnet-5-6\ntools: [read, bash]\napprovalTools: [edit]\nagents: [any]";
  const fx = await catalogOf(t, {
    any: `harness: any\n${fields}`,
    pi: `harness: pi\n${fields}`,
  });
  const args = async (name: string) => {
    const translation = translateNeutral((await fx.catalog.get(name, fx.dir))!);
    assert.ok("definition" in translation);
    const plan = await fx.catalog.plan(translation.definition, { cwd: fx.dir });
    await plan.dispose();
    return plan.args;
  };
  assert.deepEqual(await args("any"), await args("pi"));
  await assert.rejects(
    async () => fx.catalog.plan((await fx.catalog.get("any", fx.dir))!, { cwd: fx.dir }),
    /reached the launch arguments untranslated/,
  );
});

test("an edit of approvalTools does not hide a pi definition's doubtful removal", async (t) => {
  const fx = await catalogOf(
    t,
    { a: "tools: [read]\napprovalTools: [mine]" },
    { a: "approvalTools: [-mine]\nexcludeTools: [mine]" },
  );
  assert.match((await fx.listing()).warnings.join("\n"), /takes away "mine", which is not/);
});
