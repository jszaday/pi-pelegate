// `harness: any` definitions read from files (#472): the warnings of the listing, and the arguments
// of the translated definition.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseNeutralFrontmatter } from "../adapters/neutral-frontmatter.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { asLeaf, definitionDelegationEnabled } from "./agent-definitions.ts";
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
  assert.match(of("wild")[0]!, /harness any\).*Name the tools instead.*will fail/s);
  // One for noTools, one for Bash; nothing from the pi check, which would name Bash again.
  assert.equal(of("bad").length, 2, of("bad").join("\n"));
  for (const warning of of("bad")) assert.match(warning, /harness any\)/);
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
    const translation = translateNeutral((await fx.catalog.get(name, fx.dir))!, "pi");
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

/** The arguments `name` gets on `harness`. */
async function planArgs(
  fx: Awaited<ReturnType<typeof catalogOf>>,
  name: string,
  harness: "pi" | "claude",
) {
  const translation = translateNeutral((await fx.catalog.get(name, fx.dir))!, harness);
  assert.ok("definition" in translation, JSON.stringify(translation));
  const plan = await fx.catalog.plan(translation.definition, { cwd: fx.dir });
  await plan.dispose();
  return plan.args;
}

const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("on Claude Code a neutral definition grants exactly the listed tools", async (t) => {
  // Spelled out, so that a row deleted from or swapped in the name table fails here.
  const table = {
    read: "Read",
    bash: "Bash",
    edit: "Edit",
    write: "Write",
    grep: "Grep",
    find: "Glob",
  };
  const fx = await catalogOf(t, {
    ...Object.fromEntries(
      Object.keys(table).map((name) => [name, `harness: any\ntools: [${name}]`]),
    ),
    none: "harness: any\ntools: []",
  });
  for (const [shared, claude] of Object.entries(table)) {
    const args = await planArgs(fx, shared, "claude");
    assert.equal(valueOf(args, "--tools"), claude, shared);
    assert.equal(valueOf(args, "--allowedTools"), claude, shared);
    assert.equal(valueOf(args, "--permission-mode"), "dontAsk");
  }
  const none = await planArgs(fx, "none", "claude");
  assert.equal(valueOf(none, "--tools"), "");
  assert.equal(none.includes("--allowedTools"), false);
});

test("a translated definition gets the arguments of the equivalent Claude Code definition", async (t) => {
  const fields = "model: anthropic/claude-sonnet-5-6\nagents: [any]";
  const fx = await catalogOf(
    t,
    {
      any: `harness: any\n${fields}\ntools: [read, bash, grep]`,
      claude: `harness: claude\n${fields}\ntools: [Read, Bash, Grep]\nnoSkills: true`,
      skilled: "harness: any\ntools: [read]\ninheritSkills: true",
      shellless: "harness: any\ntools: [read, bash]",
      closed: "harness: any\ntools: [read]\nexcludeTools: [delegate_agent]\nagents: [any]",
    },
    { shellless: "tools: [-bash]" },
  );
  assert.deepEqual(await planArgs(fx, "any", "claude"), await planArgs(fx, "claude", "claude"));
  assert.equal(
    (await planArgs(fx, "skilled", "claude")).includes("--disable-slash-commands"),
    false,
  );
  const shellless = await planArgs(fx, "shellless", "claude");
  assert.equal(valueOf(shellless, "--tools"), "Read");
  assert.doesNotMatch(shellless.join(" "), /Bash|PowerShell|Monitor/);
  assert.equal(valueOf(await planArgs(fx, "closed", "claude"), "--tools"), "Read");
});

test("list says which harnesses a neutral definition runs on, and why not the other", async (t) => {
  const fx = await catalogOf(t, {
    both: "harness: any\ntools: [read]",
    pionly: "harness: any\ntools: [read]\napprovalTools: [bash]",
    claudeonly: "harness: any\ntools: [read]\nexcludeTools: [write]\nskills: [missing]",
    other: "harness: any\ntools: [read]\nmodel: google/gemini",
    broken: "harness: any\ntools: [ls]",
    pinned: "tools: [read]",
  });
  const { warnings, definitions } = await fx.listing();
  const runsOn = Object.fromEntries(definitions.map((d) => [d.name, d.runsOn]));
  assert.deepEqual(runsOn, {
    both: ["pi", "claude"],
    pionly: ["pi"],
    claudeonly: ["pi"],
    other: ["pi"],
    broken: undefined,
    pinned: undefined,
  });
  const of = (name: string) => warnings.filter((w) => w.includes(`${name}.md`)).join("\n");
  assert.equal(of("both"), "");
  assert.match(of("pionly"), /approvalTools.*Launching it on claude will fail/s);
  assert.match(of("claudeonly"), /skills.*Launching it on claude will fail/s);
  assert.match(of("other"), /google.*Launching it on claude will fail/s);
  assert.doesNotMatch(of("other"), /on pi /);
  // A broken rule of the definition itself is one warning for both harnesses.
  assert.equal(of("broken").split("\n").length, 1);
});

test("delegation taken away is denied to Claude Code as in a pinned definition", async (t) => {
  for (const taken of ["tools: []", "tools: [read]\nexcludeTools: [delegate_agent]"]) {
    const fx = await catalogOf(t, {
      any: `harness: any\nagents: [any]\n${taken}`,
      claude: `harness: claude\nagents: [any]\nnoSkills: true\n${taken.replace("read", "Read")}`,
    });
    const any = await planArgs(fx, "any", "claude");
    assert.match(valueOf(any, "--disallowedTools")!, /mcp__pelegate__delegate_agent/, taken);
    assert.deepEqual(any, await planArgs(fx, "claude", "claude"), taken);
    // At the depth limit neither has anything to deny.
    const leaf = async (name: string) => {
      const translation = translateNeutral((await fx.catalog.get(name, fx.dir))!, "claude");
      assert.ok("definition" in translation);
      const plan = await fx.catalog.plan(asLeaf(translation.definition), { cwd: fx.dir });
      await plan.dispose();
      return plan.args;
    };
    assert.deepEqual(await leaf("any"), await leaf("claude"), taken);
  }
});

test("extra tools reach the arguments of a plan, and only a bad one warns", async (t) => {
  const fx = await catalogOf(
    t,
    {
      ok: "harness: any\ntools: [read]\npiTools: [ls]\nclaudeTools: [WebFetch]",
      pinned: "harness: any\ntools: [read]\nclaudeTools: [WebFetch]",
      bad: "harness: any\ntools: [read]\npiTools: ls",
      one: "piTools: [ls]",
    },
    { pinned: "harness: pi\nclaudeTools: []", bad: "tools: [-read]" },
  );
  const { warnings, definitions } = await fx.listing();
  assert.equal(warnings.length, 2, warnings.join("\n"));
  assert.match(warnings.join("\n"), /bad\.md: agent bad field piTools .*list of tool names/u);
  assert.match(warnings.join("\n"), /one\.md: agent one field piTools: .*harness any.*will fail/su);
  // Neither refusal skipped a file, so the override still narrows.
  assert.deepEqual(definitions.find((d) => d.name === "bad")!.frontmatter.tools, []);

  const ok = (await fx.catalog.get("ok", fx.dir))!;
  const pi = translateNeutral(ok, "pi");
  assert.ok("definition" in pi);
  const plan = await fx.catalog.plan(pi.definition, { cwd: fx.dir });
  assert.equal(plan.args[plan.args.indexOf("--tools") + 1], "read,ls,mcp__");
  assert.deepEqual(plan.extraTools, ["ls"]);
  const claude = translateNeutral(ok, "claude");
  assert.ok("definition" in claude);
  const other = await fx.catalog.plan(claude.definition, { cwd: fx.dir });
  assert.equal(other.args[other.args.indexOf("--tools") + 1], "Read,WebFetch");
  assert.equal(other.extraTools, undefined);
});
