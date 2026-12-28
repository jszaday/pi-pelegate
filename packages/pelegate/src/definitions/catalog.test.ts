import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseNeutralFrontmatter as parseFrontmatter } from "../adapters/neutral-frontmatter.ts";
import { fileURLToPath } from "node:url";
import type { DefinitionSource, SkillRef } from "../ports/definitions.ts";
import { DEFAULTS, type Settings } from "../settings/schema.ts";
import { definitionDelegationEnabled } from "./agent-definitions.ts";
import { createDefinitionCatalog, type DefinitionCatalogOptions } from "./catalog.ts";

const BUNDLED = fileURLToPath(new URL("./agents", import.meta.url));

interface Fixture {
  dir: string;
  bundled: string;
  global: string;
  project: string;
  legacy: string;
  delegation: Settings["delegation"];
  skills: Map<string, string>;
  trusted: boolean;
  catalog: ReturnType<typeof createDefinitionCatalog>;
}

async function fixture(
  t: TestContext,
  extra: Partial<DefinitionCatalogOptions> = {},
  delegation: Partial<Settings["delegation"]> = {},
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-def-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fx = {
    dir,
    bundled: join(dir, "bundled"),
    global: join(dir, "global"),
    project: join(dir, "project"),
    legacy: join(dir, "legacy"),
    delegation: { ...DEFAULTS.delegation, ...delegation },
    skills: new Map<string, string>(),
    trusted: true,
  } as Fixture;
  const source: DefinitionSource = {
    roots: () => ({
      builtin: fx.bundled,
      global: fx.global,
      ...(fx.trusted ? { project: fx.project } : {}),
    }),
    resolveSkills: async (names): Promise<SkillRef[]> =>
      names.flatMap((name) => (fx.skills.has(name) ? [{ name, path: fx.skills.get(name)! }] : [])),
  };
  fx.catalog = createDefinitionCatalog({
    source,
    parseFrontmatter,
    getSettings: () => ({ delegation: fx.delegation }),
    tempRoot: join(dir, "tmp"),
    ...extra,
  });
  return fx;
}

async function put(root: string, file: string, text: string): Promise<string> {
  const path = join(root, file);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  return path;
}

const md = (frontmatter: string, body = "") => `---\n${frontmatter}\n---\n${body}`;

/** The required tools as the composition roots give them, reduced to what the removals need. */
const requiredTools: DefinitionCatalogOptions["requiredTools"] = (definition) => [
  "await_owner",
  ...(definitionDelegationEnabled(definition) ? ["delegate_agent", "resume_agent"] : []),
];

const planFor = async (fx: Fixture, name: string) =>
  fx.catalog.plan((await fx.catalog.get(name, fx.dir))!, { cwd: fx.dir });

test("a removal in another spelling is refused at launch and listed, never skipped (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  for (const [name, field, meant] of [
    ["cased", "excludeTools: [BASH]", "bash"],
    ["claude", "excludeTools: [Glob]", "find"],
    ["mcp", "excludeTools: [mcp__pelegate__resume_agent]", "resume_agent"],
  ]) {
    await put(fx.global, `${name}.md`, md(`name: ${name}\n${field}`));
    const refusal = new RegExp(`agent ${name} takes away .*Write "${meant}" instead`);
    await assert.rejects(planFor(fx, name!), refusal);
    const { warnings } = await fx.catalog.list(fx.dir);
    assert.ok(
      warnings.some((warning) => refusal.test(warning) && warning.endsWith("will fail.")),
      `${name}: ${warnings.join("\n")}`,
    );
  }
  // An override stays in force, so the wider definition under it does not run instead.
  await put(fx.global, "wide.md", md("name: wide\ntools: [read, bash]"));
  await put(fx.project, "wide.md", md("name: wide\nexcludeTools: [Bash]"));
  assert.equal((await fx.catalog.get("wide", fx.dir))!.origin, "project");
  await assert.rejects(planFor(fx, "wide"), /Write "bash" instead/);
});

test("a -name entry of tools is judged like excludeTools (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  await put(fx.global, "rel.md", md('name: rel\ntools: ["-Bash"]'));
  await put(fx.global, "over.md", md("name: over\ntools: [read, bash]"));
  await put(fx.project, "over.md", md('name: over\ntools: ["-Bash"]'));
  await put(fx.global, "typo.md", md("name: typo\ntools: [read, bash]"));
  await put(fx.project, "typo.md", md('name: typo\ntools: ["-bsh"]'));
  await assert.rejects(planFor(fx, "rel"), /takes away "Bash".*Write "bash"/);
  await assert.rejects(planFor(fx, "over"), /takes away "Bash".*Write "bash"/);
  assert.match((await planFor(fx, "typo")).warnings!.join(), /takes away "bsh"/);
});

test("a removal that leaves nothing behind is not refused, and one that matched is quiet (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  for (const [name, fields] of [
    ["both", "excludeTools: [bash, Bash]"],
    ["closed", "tools: [read]\nexcludeTools: [Bash]"],
    ["bare", "noTools: true\nexcludeTools: [Glob]"],
    ["mcp", "tools: [read]\nexcludeTools: [mcp__pelegate__resume_agent]"],
    ["listed", "tools: [ext_tool]\nexcludeTools: [ext_tool]"],
    [
      "companion",
      "excludeTools: [bg_adopt, bg_kill, bg_status, bg_wait, bg_output, bg_write, bg_monitor]",
    ],
  ]) {
    await put(fx.global, `${name}.md`, md(`name: ${name}\n${fields}`));
    assert.equal((await planFor(fx, name!)).warnings, undefined, name);
  }
  await put(fx.global, "edit.md", md("name: edit\ntools: [read, ext_tool]"));
  await put(fx.project, "edit.md", md('name: edit\ntools: ["-ext_tool"]'));
  assert.equal((await planFor(fx, "edit")).warnings, undefined);
  assert.deepEqual((await fx.catalog.list(fx.dir)).warnings, []);
});

test("a removal that names a tool of the owner is valid, whatever it spells (#504)", async (t) => {
  const fx = await fixture(t, {
    requiredTools,
    ownerTools: () => ({ held: ["Grep", "web_search"], gated: [] }),
  });
  await put(fx.global, "x.md", md("name: x\nexcludeTools: [Grep, web_search]"));
  await put(fx.global, "y.md", md("name: y\nexcludeTools: [Glob]"));
  assert.equal((await planFor(fx, "x")).warnings, undefined);
  await assert.rejects(planFor(fx, "y"), /Write "find"/);
});

test("with tools.namePrefix, a removal of a pelegate tool reaches the registered name (#504)", async (t) => {
  const prefixed: DefinitionCatalogOptions["requiredTools"] = (definition) =>
    requiredTools(definition).map((name) => `pg_${name}`);
  const fx = await fixture(t, {
    requiredTools: prefixed,
    getSettings: () => ({
      delegation: DEFAULTS.delegation,
      tools: { ...DEFAULTS.tools, namePrefix: "pg_" },
    }),
  });
  await put(fx.global, "a.md", md("name: a\nagents: [a]\nexcludeTools: [delegate_agent]"));
  await put(fx.global, "b.md", md('name: b\ntools: ["-steer_agent"]'));
  await put(fx.global, "c.md", md("name: c\nagents: [a]\nexcludeTools: [resume_agent]"));
  const excluded = async (name: string) => {
    const { args } = await planFor(fx, name);
    return args[args.indexOf("--exclude-tools") + 1]!.split(",");
  };
  assert.deepEqual(await excluded("a"), ["delegate_agent", "pg_delegate_agent"]);
  assert.deepEqual(await excluded("b"), ["steer_agent", "pg_steer_agent"]);
  await assert.rejects(planFor(fx, "c"), /cannot remove required tool "pg_resume_agent"/);
});

test("a refusal never advises a name that would be refused (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  await put(
    fx.global,
    "a.md",
    md("name: a\nagents: [a]\nexcludeTools: [mcp__pelegate__resume_agent]"),
  );
  await put(fx.global, "b.md", md("name: b\nexcludeTools: [await_owner]"));
  await assert.rejects(planFor(fx, "a"), (error: Error) => {
    assert.match(error.message, /cannot remove required tool "resume_agent"/);
    assert.doesNotMatch(error.message, /Write /);
    return true;
  });
  await assert.rejects(planFor(fx, "b"), (error: Error) => {
    assert.doesNotMatch(error.message, /delegate_agent/);
    return true;
  });
});

test("approvalTools gates a delegation tool the child no longer has like any absent tool (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  await put(
    fx.global,
    "a.md",
    md("name: a\nagents: [a]\ntools: [read]\napprovalTools: [steer_agent]"),
  );
  await put(fx.project, "a.md", md('name: a\ntools: ["-delegate_agent"]'));
  assert.deepEqual((await planFor(fx, "a")).approvalTools, ["steer_agent"]);
});

test("an unknown removal warns in the listing and the plan; known names and patterns do not (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  await put(fx.global, "typo.md", md("name: typo\nexcludeTools: [bsh]"));
  await put(
    fx.global,
    "fine.md",
    md(
      'name: fine\nexcludeTools: [bash, powershell, ls, resume_agent, list_peers, read_mcp_resource, "web_*", mcp__db__query, "mcp__db__*", mcp__]',
    ),
  );
  const { warnings } = await fx.catalog.list(fx.dir);
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0]!, /typo\.md: agent typo takes away "bsh".*check the spelling/);
  const plan = await planFor(fx, "typo");
  assert.match(plan.warnings!.join(), /"bsh"/);
  assert.ok(plan.args.includes("bsh"));
  assert.equal((await planFor(fx, "fine")).warnings, undefined);
});

test("excludeTools cannot take a required tool from a child (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  await put(fx.global, "lead.md", md("name: lead\nagents: [lead]\nexcludeTools: [resume_agent]"));
  await put(fx.global, "mute.md", md("name: mute\nexcludeTools: [await_owner]"));
  await assert.rejects(planFor(fx, "lead"), /cannot remove required tool "resume_agent"/);
  await assert.rejects(planFor(fx, "mute"), /cannot remove required tool "await_owner"/);
  const { warnings } = await fx.catalog.list(fx.dir);
  assert.ok(warnings.some((w) => /lead\.md: .*except at delegation\.maxAgentDepth/.test(w)));
  assert.ok(warnings.some((w) => /mute\.md: .*Launching it will fail\.$/.test(w)));
});

test("an explicit -delegate_agent takes delegation away, also from a list with other tools (#504)", async (t) => {
  const fx = await fixture(t, { requiredTools });
  await put(fx.global, "one.md", md('name: one\nagents: [one]\ntools: [read, "-delegate_agent"]'));
  await put(fx.global, "two.md", md("name: two\nagents: [two]\ntools: [read]"));
  await put(fx.project, "two.md", md('name: two\ntools: ["-delegate_agent"]'));
  for (const name of ["one", "two"]) {
    const definition = (await fx.catalog.get(name, fx.dir))!;
    assert.equal(definitionDelegationEnabled(definition), false, name);
    assert.ok(!(await planFor(fx, name)).args.join().includes("delegate_agent,"), name);
  }
  // A later "+delegate_agent" is the last word, so delegation is back.
  await put(fx.project, "one.md", md('name: one\ntools: ["+delegate_agent"]'));
  assert.equal(definitionDelegationEnabled((await fx.catalog.get("one", fx.dir))!), true);
});

test("list warns when tools: [] or noTools takes a listed agents delegation away", async (t) => {
  const fx = await fixture(t);
  for (const [name, fields] of [
    ["closed", "tools: []"],
    ["off", "noTools: true"],
    ["chosen", "tools: []\nexcludeTools: [delegate_agent]"],
    ["kept", "tools: [read]"],
    ["regranted", "noTools: true\ntools: [delegate_agent]"],
  ])
    await put(fx.global, `${name}.md`, md(`name: ${name}\nagents: [kept]\n${fields}`));
  const { warnings } = await fx.catalog.list(fx.dir);
  assert.deepEqual(
    warnings.flatMap((w) => /agent (\w+) lists agents, but/.exec(w)?.[1] ?? []).sort(),
    ["closed", "off"],
  );
});

test("the bundled catalog is exactly one neutral generalist that inherits pi's defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-def-test-"));
  const catalog = createDefinitionCatalog({
    source: {
      roots: () => ({ builtin: BUNDLED, global: join(dir, "g") }),
      resolveSkills: async () => [],
    },
    parseFrontmatter,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
    tempRoot: dir,
  });
  try {
    const { definitions, warnings } = await catalog.list(dir);
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      definitions.map((d) => d.name),
      ["generalist"],
    );
    const [generalist] = definitions;
    assert.equal(generalist!.origin, "builtin");
    assert.equal(generalist!.frontmatter.enabled, true);
    assert.match(generalist!.frontmatter.description ?? "", /placeholder/i);
    // Content fields only: `path` is the checkout's absolute path and may legitimately contain any word.
    const { path: _path, ...content } = generalist!;
    assert.doesNotMatch(JSON.stringify(content), /herdsman|supervisor|coordinator|codemode/i);
    const plan = await catalog.plan(generalist!, { cwd: dir });
    // Negative control: the former generalist emitted all of these.
    for (const flag of [
      "--no-extensions",
      "--no-skills",
      "--tools",
      "--exclude-tools",
      "--no-tools",
      "--no-context-files",
    ])
      assert.ok(!plan.args.includes(flag), flag);
    await plan.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("layers apply bundled, then global, then project, and the last definer owns the path", async (t) => {
  const fx = await fixture(t);
  await put(
    fx.bundled,
    "a.md",
    md("name: a\ndescription: base\ntools: [read, bash]\nagents: [b]", "base body"),
  );
  await put(fx.bundled, "b.md", md("name: b"));
  const globalPath = await put(
    fx.global,
    "a.md",
    md("name: a\ndescription: global\ntools: ['+write', '-bash']\nbodyMode: append", "global body"),
  );
  const projectPath = await put(fx.project, "a.md", md("name: a\nmodel: p/m"));
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.deepEqual(warnings, []);
  const a = definitions.find((d) => d.name === "a")!;
  assert.equal(a.frontmatter.description, "global");
  assert.deepEqual(a.frontmatter.tools, ["read", "write"]);
  assert.equal(a.frontmatter.model, "p/m");
  assert.equal(a.body, "base body\n\nglobal body");
  assert.equal(a.origin, "project");
  assert.equal(a.path, projectPath);
  assert.equal(definitions.find((d) => d.name === "b")!.origin, "builtin");
  // Without the project layer the global overlay is the last definer.
  fx.trusted = false;
  const untrusted = (await fx.catalog.list(fx.dir)).definitions.find((d) => d.name === "a")!;
  assert.equal(untrusted.path, globalPath);
  assert.equal(untrusted.frontmatter.model, undefined);
});

test("an untrusted project contributes no definitions, even new ones", async (t) => {
  const fx = await fixture(t);
  await put(fx.project, "only-project.md", md("name: only-project"));
  assert.ok((await fx.catalog.get("only-project", fx.dir)) !== undefined);
  fx.trusted = false;
  assert.equal(await fx.catalog.get("only-project", fx.dir), undefined);
});

test("extra global roots rank above bundled and below the primary global root", async (t) => {
  const fx = await fixture(t, {});
  const withLegacy = createDefinitionCatalog({
    source: {
      roots: () => ({ builtin: fx.bundled, global: fx.global }),
      resolveSkills: async () => [],
    },
    parseFrontmatter,
    getSettings: () => ({ delegation: fx.delegation }),
    extraGlobalRoots: () => [fx.legacy],
  });
  await put(fx.bundled, "a.md", md("name: a\ndescription: bundled"));
  await put(fx.legacy, "a.md", md("name: a\ndescription: legacy\nmodel: legacy/m"));
  await put(fx.legacy, "old.md", md("name: old"));
  await put(fx.global, "a.md", md("name: a\ndescription: global"));
  const a = (await withLegacy.get("a", fx.dir))!;
  assert.equal(a.frontmatter.description, "global");
  assert.equal(a.frontmatter.model, "legacy/m");
  assert.equal((await withLegacy.get("old", fx.dir))!.origin, "global");
  // Negative control: the catalog without the extra root does not see the legacy-only agent.
  assert.equal(await fx.catalog.get("old", fx.dir), undefined);
});

test("an invalid file is skipped with its path, cause and action; valid files still load", async (t) => {
  const fx = await fixture(t);
  const bad = await put(fx.global, "bad.md", md("name: bad\nthinking: extreme"));
  await put(fx.global, "good.md", md("name: good"));
  await put(fx.global, "broken-yaml.md", md("name: [oops"));
  await put(fx.global, "no-name.md", md("description: nameless"));
  await put(fx.global, "list-root.md", "---\n- a\n- b\n---\n");
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.deepEqual(
    definitions.map((d) => d.name),
    ["good"],
  );
  assert.equal(warnings.length, 4);
  assert.ok(
    warnings.some((w) => w.includes("list-root.md") && /top-level `key: value` line/.test(w)),
  );
  const badWarning = warnings.find((w) => w.includes(bad))!;
  assert.match(badWarning, /field thinking: must be one of/);
  assert.match(badWarning, /was skipped; fix the file or remove it/);
  assert.ok(warnings.some((w) => w.includes("broken-yaml.md") && /was skipped/.test(w)));
  assert.ok(warnings.some((w) => /field name: must be a non-empty string/.test(w)));
});

test("frontmatter a parser reads as a list is skipped as not a mapping", async (t) => {
  // pi's YAML parser returns the list; the neutral parser above refuses it first.
  const fx = await fixture(t, {
    parseFrontmatter: () => ({ frontmatter: ["a"] as never, body: "" }),
  });
  const path = await put(fx.global, "list-root.md", "---\n- a\n---\n");
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.deepEqual(definitions, []);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes(path) && /must be a YAML mapping/.test(warnings[0]!));
});

test("a bad overlay stops the name it is over, rather than leaving the base in effect", async (t) => {
  const fx = await fixture(t);
  await put(fx.bundled, "a.md", md("name: a\ndescription: base"));
  const overlay = await put(fx.project, "a.md", md("name: a\nskills: ['-']"));
  const { definitions, warnings, refused } = await fx.catalog.list(fx.dir);
  assert.deepEqual(definitions, []);
  assert.equal(await fx.catalog.get("a", fx.dir), undefined);
  assert.match(refused!.get("a")!.cause, /modifiers require a non-empty name/);
  assert.ok(
    warnings.some((w) => w.includes(overlay) && /modifiers require a non-empty name/.test(w)),
  );
});

test("a standalone definition may not use bodyMode", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "solo.md", md("name: solo\nbodyMode: append"));
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.deepEqual(definitions, []);
  assert.match(warnings[0]!, /bodyMode: only valid when overlaying an existing agent/);
});

test("duplicate names in one directory keep the first path and warn", async (t) => {
  const fx = await fixture(t);
  const first = await put(fx.global, "a/one.md", md("name: dup\ndescription: first"));
  const second = await put(fx.global, "b/two.md", md("name: dup\ndescription: second"));
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.equal(definitions[0]!.frontmatter.description, "first");
  assert.equal(definitions[0]!.path, first);
  assert.match(warnings[0]!, new RegExp(`already defined by ${first}.*${second} was skipped`));
});

test("unknown frontmatter keys load with a one-line warning", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "a.md", md("name: a\ntool: [read]"));
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.equal(definitions.length, 1);
  assert.equal(definitions[0]!.frontmatter.tool !== undefined, true);
  assert.match(warnings[0]!, /unknown frontmatter field\(s\) tool .*Check the spelling/);
});

test("a missing root is silent, a file in its place warns, example files and symlinks behave", async (t) => {
  const fx = await fixture(t);
  assert.deepEqual((await fx.catalog.list(fx.dir)).warnings, []);
  await writeFile(fx.project, "not a directory");
  assert.match((await fx.catalog.list(fx.dir)).warnings[0]!, /is not a directory\. Remove it/);
  await rm(fx.project);
  await put(fx.global, "skip.example.md", md("name: example"));
  const target = await put(fx.dir, "elsewhere/real.md", md("name: linked"));
  await mkdir(fx.global, { recursive: true });
  await symlink(target, join(fx.global, "linked.md"));
  const { definitions } = await fx.catalog.list(fx.dir);
  assert.deepEqual(
    definitions.map((d) => d.name),
    ["linked"],
  );
});

test("oversized definition files are skipped under delegation.definitionFileMaxBytes", async (t) => {
  const fx = await fixture(t, {}, { definitionFileMaxBytes: 1024 });
  await put(fx.global, "big.md", md("name: big", "x".repeat(2000)));
  await put(fx.global, "small.md", md("name: small"));
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.deepEqual(
    definitions.map((d) => d.name),
    ["small"],
  );
  assert.match(warnings[0]!, /over delegation\.definitionFileMaxBytes \(1024\)/);
});

test("disabled definitions are listed but not returned by get", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "off.md", md("name: off\nenabled: false"));
  await put(fx.global, "on.md", md("name: on"));
  const { definitions } = await fx.catalog.list(fx.dir);
  assert.deepEqual(
    definitions.map((d) => [d.name, d.frontmatter.enabled]),
    [
      ["off", false],
      ["on", true],
    ],
  );
  assert.equal(await fx.catalog.get("off", fx.dir), undefined);
  assert.equal((await fx.catalog.get("on", fx.dir))!.name, "on");
  assert.equal(await fx.catalog.get("missing", fx.dir), undefined);
});

test("a missing agents reference warns without hiding the definition", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "a.md", md("name: a\nagents: [ghost]"));
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.equal(definitions.length, 1);
  assert.match(warnings[0]!, /"ghost".*delegating to it will fail\. Add that definition/);
});

test("a cancelled signal stops discovery", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "a.md", md("name: a"));
  const controller = new AbortController();
  controller.abort(new Error("stop"));
  await assert.rejects(fx.catalog.list(fx.dir, controller.signal), /stop/);
});

test("plan writes the body to a private file and dispose removes it", async (t) => {
  const fx = await fixture(t);
  await put(
    fx.global,
    "a.md",
    md("name: a\ninheritProjectContext: true\nsystemPromptMode: replace", "Be brief.\n\nSecond."),
  );
  const definition = (await fx.catalog.get("a", fx.dir))!;
  const plan = await fx.catalog.plan(definition, { cwd: fx.dir });
  const flag = plan.args.indexOf("--system-prompt");
  assert.ok(flag >= 0);
  const promptPath = plan.args[flag + 1]!;
  assert.equal(await readFile(promptPath, "utf8"), "Be brief.\n\nSecond.");
  assert.equal((await stat(promptPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(promptPath, ".."))).mode & 0o777, 0o700);
  await plan.dispose();
  await assert.rejects(stat(promptPath), /ENOENT/);
  await plan.dispose();
  assert.deepEqual(await readdir(join(fx.dir, "tmp")), []);
});

test("a claude definition's body goes inline as --append-system-prompt and writes no file", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "c.md", md("name: c\nharness: claude\nmodel: opus", "Be brief.\n\nSecond."));
  const plan = await fx.catalog.plan((await fx.catalog.get("c", fx.dir))!, { cwd: fx.dir });
  assert.deepEqual(plan.args, [
    "--model",
    "opus",
    "--append-system-prompt",
    "Be brief.\n\nSecond.",
  ]);
  await assert.rejects(readdir(join(fx.dir, "tmp")), /ENOENT/);
  await plan.dispose();
});

test("a body-less definition creates no files", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "a.md", md("name: a"));
  const plan = await fx.catalog.plan((await fx.catalog.get("a", fx.dir))!, { cwd: fx.dir });
  assert.equal(plan.args.includes("--append-system-prompt"), false);
  await assert.rejects(readdir(join(fx.dir, "tmp")), /ENOENT/);
  await plan.dispose();
});

test("a launch failure after the prompt file exists leaves no temp files behind", async (t) => {
  const fx = await fixture(t, { requiredTools: () => ["child_tool"] });
  await put(fx.global, "a.md", md("name: a\ntools: ['-child_tool']", "body"));
  await assert.rejects(
    fx.catalog.plan((await fx.catalog.get("a", fx.dir))!, { cwd: fx.dir }),
    /cannot remove required tool/,
  );
  assert.deepEqual(await readdir(join(fx.dir, "tmp")), []);
});

test("body @file lines resolve against the definition and expand into the prompt", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "notes/rules.txt", "RULES\nline two");
  await put(fx.global, "a.md", md("name: a", "Intro\n@./notes/rules.txt\nOutro @./not-a-line"));
  const definition = (await fx.catalog.get("a", fx.dir))!;
  assert.match(definition.body, new RegExp(`^Intro\\n@${fx.global}/notes/rules\\.txt\\n`));
  const plan = await fx.catalog.plan(definition, { cwd: fx.dir });
  const promptPath = plan.args[plan.args.indexOf("--append-system-prompt") + 1]!;
  assert.equal(await readFile(promptPath, "utf8"), "Intro\nRULES\nline two\nOutro @./not-a-line");
  await plan.dispose();
});

test("a missing, binary or oversized @file fails the plan with the file and an action", async (t) => {
  const fx = await fixture(t, {}, { definitionBodyFileMaxBytes: 1024 });
  await put(fx.global, "a.md", md("name: a", "@./gone.txt"));
  await put(fx.global, "b.md", md("name: b", "@./bin.dat"));
  await writeFile(join(fx.global, "bin.dat"), Buffer.from([1, 0, 2]));
  await put(fx.global, "c.md", md("name: c", "@./huge.txt"));
  await writeFile(join(fx.global, "huge.txt"), "x".repeat(2000));
  const plan = async (name: string) =>
    fx.catalog.plan((await fx.catalog.get(name, fx.dir))!, { cwd: fx.dir });
  await assert.rejects(plan("a"), /Cannot include .*gone\.txt.*ENOENT.*create the file/s);
  await assert.rejects(plan("b"), /binary content/);
  await assert.rejects(plan("c"), /over delegation\.definitionBodyFileMaxBytes \(1024\)/);
  assert.equal((await readdir(join(fx.dir, "tmp")).catch(() => [])).length, 0);
});

test("skills resolve to pi paths; unknown skills fail the plan with an action", async (t) => {
  const fx = await fixture(t);
  fx.skills.set("review", "/skills/review/SKILL.md");
  await put(fx.global, "ok.md", md("name: ok\nnoSkills: true\nskills: [review]"));
  await put(fx.global, "bad.md", md("name: bad\nskills: [review, nope]"));
  const ok = await fx.catalog.plan((await fx.catalog.get("ok", fx.dir))!, { cwd: fx.dir });
  assert.deepEqual(ok.args.slice(ok.args.indexOf("--no-skills")), [
    "--no-skills",
    "--skill",
    "/skills/review/SKILL.md",
  ]);
  await assert.rejects(
    fx.catalog.plan((await fx.catalog.get("bad", fx.dir))!, { cwd: fx.dir }),
    /skills pi cannot find: nope\. Install them/,
  );
});

test("assignment models honor delegation.allowAgentModelOverrides and allowedAgentModels", async (t) => {
  const definitionText = md("name: a\nmodel: def/model\nthinking: low");
  const off = await fixture(t);
  await put(off.global, "a.md", definitionText);
  const definition = (await off.catalog.get("a", off.dir))!;
  await assert.rejects(
    off.catalog.plan(definition, { cwd: off.dir, model: "x/y" }),
    /allowAgentModelOverrides is false/,
  );
  const unchanged = await off.catalog.plan(definition, { cwd: off.dir });
  assert.deepEqual(unchanged.args.slice(0, 4), ["--model", "def/model", "--thinking", "low"]);

  const on = await fixture(t, {}, { allowAgentModelOverrides: true, allowedAgentModels: ["x/y"] });
  await put(on.global, "a.md", definitionText);
  const onDefinition = (await on.catalog.get("a", on.dir))!;
  await assert.rejects(
    on.catalog.plan(onDefinition, { cwd: on.dir, model: "x/other" }),
    /not in delegation\.allowedAgentModels/,
  );
  const picked = await on.catalog.plan(onDefinition, { cwd: on.dir, model: "x/y" });
  assert.deepEqual(picked.args.slice(0, 2), ["--model", "x/y"]);
  assert.equal(picked.args.includes("--thinking"), false);
  const withThinking = await on.catalog.plan(onDefinition, {
    cwd: on.dir,
    model: "x/y",
    thinking: "high",
  });
  assert.deepEqual(withThinking.args.slice(0, 4), ["--model", "x/y", "--thinking", "high"]);
});

test("an invalid assignment thinking level is refused with the valid levels", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "a.md", md("name: a"));
  await assert.rejects(
    fx.catalog.plan((await fx.catalog.get("a", fx.dir))!, { cwd: fx.dir, thinking: "turbo" }),
    /"turbo" is not valid\. Use one of off, minimal/,
  );
});

test("partial context inheritance asks the loader for the child's cwd and appends only selected files", async (t) => {
  const seen: string[] = [];
  const fx = await fixture(t, {
    loadContextFiles: async (cwd) => {
      seen.push(cwd);
      return [
        { path: "/g/AGENTS.md", kind: "global" },
        { path: "/p/AGENTS.md", kind: "project" },
      ];
    },
  });
  await put(
    fx.global,
    "a.md",
    md(
      "name: a\ninheritProjectContext: true\ninheritGlobalContext: false\ninheritAncestorContext: false",
    ),
  );
  await put(fx.global, "all.md", md("name: all\ninheritProjectContext: true"));
  const plan = await fx.catalog.plan((await fx.catalog.get("a", fx.dir))!, { cwd: "/work" });
  assert.deepEqual(plan.args.slice(0, 3), [
    "--no-context-files",
    "--append-system-prompt",
    "/p/AGENTS.md",
  ]);
  assert.deepEqual(seen, ["/work"]);
  const all = await fx.catalog.plan((await fx.catalog.get("all", fx.dir))!, { cwd: "/work" });
  assert.equal(all.args.includes("--no-context-files"), false);
  assert.deepEqual(seen, ["/work"]);
});

test("list resolves the harness once: absent means pi, a named harness is kept", async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "plain.md", md("name: plain"));
  await put(fx.global, "cc.md", md("name: cc\nharness: claude"));
  const { definitions } = await fx.catalog.list(fx.dir);
  assert.equal(definitions.find((d) => d.name === "plain")!.frontmatter.harness, "pi");
  assert.equal(definitions.find((d) => d.name === "cc")!.frontmatter.harness, "claude");
});

test("list warns about a claude definition that cannot launch, and plan refuses it", async (t) => {
  const fx = await fixture(t, { requiredTools: () => ["notify_owner"] });
  await put(fx.global, "bad.md", md("name: bad\nharness: claude\nthinking: off\ntools: [red]"));
  await put(fx.global, "off.md", md("name: off\nharness: claude\nenabled: false\ntools: [red]"));
  // delegate_agent is dropped at the depth limit, so its warning says where the launch works.
  await put(fx.global, "nest.md", md("name: nest\nharness: claude\ntools: [delegate_agent]"));
  await put(fx.global, "good.md", md("name: good\nharness: claude\ntools: [read, notify_owner]"));
  const { definitions, warnings } = await fx.catalog.list(fx.dir);
  assert.equal(definitions.length, 4, "a warning does not remove a definition");
  assert.equal(warnings.length, 3);
  assert.match(
    warnings[2]!,
    /nest\.md: agent nest field tools: .*except at delegation\.maxAgentDepth\./,
  );
  assert.match(warnings[0]!, /bad\.md: agent bad field thinking: .*Launching it will fail\./);
  assert.match(warnings[1]!, /bad\.md: agent bad field tools: .*Launching it will fail\./);
  const plan = async (name: string) =>
    fx.catalog.plan((await fx.catalog.get(name, fx.dir))!, { cwd: fx.dir });
  await assert.rejects(plan("bad"), /field thinking:[^]*field tools:/);
  await assert.rejects(plan("nest"), /field tools:.*may not delegate/);
  const good = await plan("good");
  assert.equal(good.args[good.args.indexOf("--tools") + 1], "Read");
  assert.equal(good.inheritedModel?.("anthropic/claude-haiku-5-5"), "claude-haiku-5-5");
  assert.equal(good.inheritedModel?.("openai/gpt-5"), undefined);
});

test("a tool removal holds when the harness is set in another layer", async (t) => {
  const fx = await fixture(t);
  const launch = async (project: string, global: string, bundled: string) => {
    await put(fx.bundled, "h.md", md(`name: h\n${bundled}`));
    await put(fx.global, "h.md", md(`name: h\n${global}`));
    await put(fx.project, "h.md", md(`name: h\n${project}`));
    return fx.catalog.plan((await fx.catalog.get("h", fx.dir))!, { cwd: fx.dir });
  };
  const list = "tools: [read, bash]";
  await assert.rejects(launch("harness: claude", 'tools: ["-Bash"]', list), /grants Bash/);
  await assert.rejects(launch('tools: ["-Bash"]', "harness: claude", list), /grants Bash/);
  const removed = await launch("harness: claude", 'tools: ["-bash"]', list);
  assert.equal(removed.args[removed.args.indexOf("--tools") + 1], "Read");
  await assert.rejects(
    launch("harness: pi", 'tools: ["-Bash"]', `harness: claude\n${list}`),
    /takes away "Bash".*Write "bash" instead/,
  );
});

// -- approvalTools: ["*"] (#377) -------------------------------------------------------------------

const toolsArg = (args: readonly string[]) => args[args.indexOf("--tools") + 1]!.split(",");

test('approvalTools "*": arguments, gated list and report agree, and each plan asks again', async (t) => {
  let held = ["read", "bash"];
  const fx = await fixture(t, { ownerTools: () => ({ held, gated: ["edit"] }) });
  await put(fx.global, "x.md", md('name: x\ntools: [read]\napprovalTools: ["*"]'));
  const definition = (await fx.catalog.get("x", fx.dir))!;
  const first = await fx.catalog.plan(definition, { cwd: fx.dir });
  assert.deepEqual(toolsArg(first.args), ["read", "bash", "mcp__"]);
  assert.deepEqual(first.approvalTools, ["bash"]);
  assert.deepEqual(first.approvalExpansion?.gated, ["bash"]);
  // A resume plans again: the owner's tools as they are then.
  held = ["read", "write", "edit"];
  const second = await fx.catalog.plan(definition, { cwd: fx.dir });
  assert.deepEqual(second.approvalTools, ["write", "edit"]);
  assert.deepEqual(second.approvalExpansion?.ownerGated, ["edit"]);
  held = ["read"];
  const none = await fx.catalog.plan(definition, { cwd: fx.dir });
  assert.deepEqual(none.approvalTools, []);
  assert.deepEqual(none.approvalExpansion, { gated: [], ownerGated: [], unusable: [] });
});

test('approvalTools "*": an overlay narrows it without losing its other fields', async (t) => {
  const fx = await fixture(t, {
    ownerTools: () => ({ held: ["read", "bash", "edit", "write"], gated: [] }),
  });
  await put(fx.global, "x.md", md('name: x\ntools: [read, edit]\napprovalTools: ["*"]'));
  await put(fx.project, "x.md", md('name: x\ntools: [read]\napprovalTools: ["-bash"]'));
  await put(fx.global, "y.md", md("name: y\ntools: [read]"));
  await put(fx.project, "y.md", md('name: y\napprovalTools: ["+*"]'));
  const { warnings } = await fx.catalog.list(fx.dir);
  assert.deepEqual(warnings, [], "an overlay may add * to a base that lists its tools");
  const gatedOf = async (name: string) =>
    (await fx.catalog.plan((await fx.catalog.get(name, fx.dir))!, { cwd: fx.dir })).approvalTools;
  assert.deepEqual(await gatedOf("x"), ["edit", "write"]);
  assert.deepEqual(await gatedOf("y"), ["bash", "edit", "write"]);
});

test('approvalTools "*" without listed tools: a warning in the listing, a refusal at launch', async (t) => {
  const fx = await fixture(t, { ownerTools: () => ({ held: ["bash"], gated: [] }) });
  await put(fx.global, "x.md", md('name: x\ntools: [read]\napprovalTools: ["*"]'));
  await put(fx.project, "x.md", md('name: x\ntools: ["+edit", "-bash"]'));
  await put(fx.global, "z.md", md('name: z\napprovalTools: ["*"]'));
  const { warnings } = await fx.catalog.list(fx.dir);
  assert.equal(warnings.length, 1, "+/- over a plain list stays a plain list");
  assert.match(warnings[0]!, /z\.md: agent z field approvalTools.*Launching it will fail/);
  await assert.rejects(
    async () => fx.catalog.plan((await fx.catalog.get("z", fx.dir))!, { cwd: fx.dir }),
    /tools is not set/,
  );
});

test('approvalTools "*": a claude agent is refused as such, also when it would gate nothing', async (t) => {
  for (const ownerTools of [undefined, () => ({ held: [], gated: [] })]) {
    const fx = await fixture(t, ownerTools ? { ownerTools } : {});
    await put(
      fx.global,
      "c.md",
      md('name: c\nharness: claude\ntools: [read]\napprovalTools: ["*"]'),
    );
    await put(fx.global, "d.md", md('name: d\nharness: claude\napprovalTools: ["*"]'));
    const { warnings } = await fx.catalog.list(fx.dir);
    // Told once that the field is refused, not to list tools: that would not help a claude agent.
    assert.equal(warnings.length, 2);
    for (const warning of warnings)
      assert.match(warning, /field approvalTools: not supported with harness claude/);
    await assert.rejects(
      async () => fx.catalog.plan((await fx.catalog.get("c", fx.dir))!, { cwd: fx.dir }),
      /not supported with harness claude/,
    );
  }
});

test('approvalTools "*": an owner that cannot list its tools is refused with the cause', async (t) => {
  const fx = await fixture(t);
  await put(fx.global, "x.md", md('name: x\ntools: [read]\napprovalTools: ["*"]'));
  await assert.rejects(
    async () => fx.catalog.plan((await fx.catalog.get("x", fx.dir))!, { cwd: fx.dir }),
    /cannot list its tools/,
  );
});
