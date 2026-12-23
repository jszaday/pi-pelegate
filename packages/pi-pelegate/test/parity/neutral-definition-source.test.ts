import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUNDLED_AGENTS_DIR } from "@jszaday/pelegate/definitions/bundled";
import { CONFIG_DIR_NAME, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { createDefinitionCatalog } from "@jszaday/pelegate/definitions/catalog";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { createNeutralDefinitionSource } from "@jszaday/pelegate/adapters/neutral-definition-source";
import { readSkillField } from "@jszaday/pelegate/adapters/neutral-skills";
import { parseNeutralFrontmatter } from "@jszaday/pelegate/adapters/neutral-frontmatter";
import { createPiDefinitionSource } from "../../src/adapters/pi-definition-source.ts";

const BUNDLED = BUNDLED_AGENTS_DIR;

test("every bundled definition parses to what pi's parser yields", async () => {
  const files = (await readdir(BUNDLED)).filter((name) => name.endsWith(".md"));
  assert.ok(files.length >= 1);
  for (const file of files) {
    const text = await readFile(join(BUNDLED, file), "utf8");
    assert.deepEqual(parseNeutralFrontmatter(text), parseFrontmatter(text), file);
  }
});

test("the supported syntax parses like pi: quotes, lists, booleans, comments, CRLF, BOM", () => {
  const text =
    "﻿---\r\nname: \"a: b\"\r\ndescription: 'it''s # fine' # trailing\r\nenabled: false\r\n" +
    '# whole-line comment\r\n\r\nmodel: p/m-1.5\r\ntools:\r\n  - read\r\n  - "bash"\r\nagents: []\r\n' +
    "extensions: [npm:x, 'y, z',]\r\nthinking: false\r\nnote:\r\nlong:\r\n  [a,\r\n   b]\r\n---\r\nBody.\r\n";
  const neutral = parseNeutralFrontmatter(text);
  assert.deepEqual(neutral, parseFrontmatter(text));
  assert.equal(neutral.frontmatter.description, "it's # fine");
});

test("files without frontmatter and unclosed fences behave like pi", () => {
  for (const text of ["no fence\n", "---\nname: a\nbody never closed"])
    assert.deepEqual(parseNeutralFrontmatter(text), parseFrontmatter(text));
});

test("double-quoted skill fields decode YAML escapes like pi's parser", () => {
  for (const value of ["foo\\u002dbar", 'a\\tb\\rc\\\\d\\"e\\x41\\bf\\fg']) {
    const text = `---\nname: "${value}"\n---\nbody`;
    assert.equal(readSkillField(text, "name"), parseFrontmatter(text).frontmatter.name, value);
  }
  assert.equal(readSkillField('---\nname: "foo\\u002dbar"\n---\n', "name"), "foo-bar");
});

test("malformed frontmatter fails with the line, field and an action", () => {
  const cases: [string, RegExp][] = [
    ["name: a\nname: b", /line 3 field name: the field appears twice. Delete/],
    [
      "name: a\ntools: [read, bash",
      /line 3 field tools: the \[ list is not closed.*Add the closing/,
    ],
    ["name: a\ntools: [read] bash", /line 3 field tools: the \[ list is not closed/],
    ['name: "open', /line 2 field name: a double-quoted string is not closed/],
    ["name: a\nmodel: x: y", /line 3 field model: the value "x: y" is not supported/],
    ["name: a\ncontext:\n  deep: 1", /line 3 field context: a nested mapping.*not supported/],
    ["  name: a", /line 2 field \(none\): cannot read "name: a"/],
    ["name: a\ntools: [a, , b]", /line 3 field tools: the list has an empty item/],
    ["name: a\ntools: [[a]]", /line 3 field tools: nested lists/],
    ["name: a\ntools: [read]]", /line 3 field tools: the list has an extra \]/],
    [
      "name: a\ndescription: >\n  folded",
      /line 3 field description: the value ">" is not supported/,
    ],
  ];
  for (const [yaml, message] of cases)
    assert.throws(() => parseNeutralFrontmatter(`---\n${yaml}\n---\nbody`), message, yaml);
});

test("the catalog loads the same definitions through either source", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-neutral-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "work");
  const globalRoot = join(agentDir, "pelegate", "agents");
  const projectRoot = join(cwd, CONFIG_DIR_NAME, "pelegate", "agents");
  await mkdir(globalRoot, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await writeFile(
    join(globalRoot, "g.md"),
    '---\nname: g\ntools: [read]\nmodel: "p/m"\n---\nGlobal.\n',
  );
  await writeFile(
    join(projectRoot, "scout.md"),
    "---\nname: scout\nbodyMode: append\n---\nMore.\n",
  );
  const shared = {
    bundledRoot: BUNDLED,
    agentDir,
    isProjectTrusted: () => true,
  };
  const getSettings = () => ({ delegation: DEFAULTS.delegation });
  const pi = createPiDefinitionSource({ ...shared, getSettings });
  const neutral = createNeutralDefinitionSource({
    ...shared,
    configDirName: CONFIG_DIR_NAME,
  });
  assert.deepEqual(neutral.roots(cwd), pi.roots(cwd));
  assert.deepEqual(neutral.legacyGlobalRoots(), pi.legacyGlobalRoots());
  const list = (source: typeof pi | typeof neutral) =>
    createDefinitionCatalog({
      source,
      parseFrontmatter: source.parseFrontmatter,
      extraGlobalRoots: () => source.legacyGlobalRoots(),
      getSettings,
    }).list(cwd);
  const viaPi = await list(pi);
  assert.ok(viaPi.definitions.some((d) => d.name === "g"));
  assert.deepEqual(await list(neutral), viaPi);
});

async function skillFixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-neutral-skill-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "work");
  const put = async (path: string, text: string) => {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
  };
  return { dir, agentDir, cwd, put };
}

const skillText = (name: string | undefined, description = "d") =>
  `---\n${name ? `name: ${name}\n` : ""}description: ${description}\n---\nBody\n`;

test("an untrusted project contributes no root and no project skills", async (t) => {
  const { agentDir, cwd, put } = await skillFixture(t);
  await put(join(cwd, ".pi", "skills", "proj", "SKILL.md"), skillText("proj"));
  const source = createNeutralDefinitionSource({
    bundledRoot: "/b",
    agentDir,
    configDirName: ".pi",
    isProjectTrusted: () => false,
  });
  assert.equal("project" in source.roots(cwd), false);
  assert.deepEqual(await source.resolveSkills([], cwd), []);
  assert.deepEqual(await source.resolveSkills(["proj"], cwd), []);
});

test("skills resolve like pi: agent dir and project, same names, same precedence", async (t) => {
  const { agentDir, cwd, put } = await skillFixture(t);
  await put(join(agentDir, "skills", "alpha", "SKILL.md"), skillText(undefined));
  await put(join(agentDir, "skills", "shared", "SKILL.md"), skillText("shared"));
  await put(join(agentDir, "skills", "flat.md"), skillText("flat"));
  await put(join(agentDir, "skills", "nested", "deep", "SKILL.md"), skillText("deep"));
  await put(join(agentDir, "skills", "nested", "loose.md"), skillText("loose"));
  await put(join(cwd, ".pi", "skills", "shared", "SKILL.md"), skillText("shared"));
  await put(join(cwd, ".pi", "skills", "proj", "SKILL.md"), skillText("proj"));
  const warnings: string[] = [];
  const shared = { bundledRoot: "/b", agentDir, isProjectTrusted: () => true };
  const neutral = createNeutralDefinitionSource({
    ...shared,
    configDirName: CONFIG_DIR_NAME,
    onWarning: (m) => warnings.push(m),
  });
  const pi = createPiDefinitionSource({
    ...shared,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  const names = ["alpha", "shared", "flat", "deep", "loose", "proj", "missing"];
  const viaNeutral = await neutral.resolveSkills(names, cwd);
  assert.deepEqual(viaNeutral, await pi.resolveSkills(names, cwd));
  assert.deepEqual(
    viaNeutral.map((s) => s.name),
    ["alpha", "shared", "flat", "deep", "proj"],
  );
  assert.equal(
    viaNeutral.find((s) => s.name === "shared")!.path,
    join(agentDir, "skills", "shared", "SKILL.md"),
  );
  assert.match(warnings.join("\n"), /Skill shared at .*work.*shadowed by .*agent/);
});

test("invalid skills warn with cause and action, and are skipped when undescribed", async (t) => {
  const { agentDir, cwd, put } = await skillFixture(t);
  await put(join(agentDir, "skills", "NoDesc", "SKILL.md"), "---\nname: nodesc\n---\nx\n");
  await put(join(agentDir, "skills", "Bad_Name", "SKILL.md"), skillText("Bad_Name"));
  const warnings: string[] = [];
  const source = createNeutralDefinitionSource({
    bundledRoot: "/b",
    agentDir,
    configDirName: ".pi",
    isProjectTrusted: () => true,
    onWarning: (m) => warnings.push(m),
  });
  const out = await source.resolveSkills(["nodesc", "Bad_Name"], cwd);
  assert.deepEqual(
    out.map((s) => s.name),
    ["Bad_Name"],
  );
  assert.match(warnings.join("\n"), /description is required. Add a description/);
  assert.match(warnings.join("\n"), /lowercase a-z.*Rename the skill/);
});

test("a definition listing a skill the neutral source finds plans, and one listing a missing skill fails", async (t) => {
  const { dir, agentDir, put } = await skillFixture(t);
  await put(join(agentDir, "skills", "x", "SKILL.md"), skillText("x"));
  await put(join(agentDir, "pelegate", "agents", "s.md"), "---\nname: s\nskills: [x]\n---\nBody\n");
  await put(
    join(agentDir, "pelegate", "agents", "m.md"),
    "---\nname: m\nskills: [nope]\n---\nBody\n",
  );
  const source = createNeutralDefinitionSource({
    bundledRoot: join(dir, "none"),
    agentDir,
    configDirName: ".pi",
    isProjectTrusted: () => false,
  });
  const catalog = createDefinitionCatalog({
    source,
    parseFrontmatter: source.parseFrontmatter,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  const planned = await catalog.plan((await catalog.get("s", dir))!, {
    cwd: dir,
  });
  t.after(() => planned.dispose());
  const at = planned.args.indexOf("--skill");
  assert.ok(at >= 0);
  assert.equal(planned.args[at + 1], join(agentDir, "skills", "x", "SKILL.md"));
  await assert.rejects(
    catalog.plan((await catalog.get("m", dir))!, { cwd: dir }),
    /lists skills pi cannot find: nope/,
  );
});

test("skill frontmatter pi's YAML accepts is not refused (block scalars, nested keys) and what it refuses is skipped (bare colon)", async (t) => {
  const { agentDir, cwd, put } = await skillFixture(t);
  const skills = join(agentDir, "skills");
  const wrap = (yaml: string) => `---\n${yaml}\n---\nBody\n`;
  await put(join(skills, "colon", "SKILL.md"), wrap("description: Use when: editing"));
  await put(
    join(skills, "folded", "SKILL.md"),
    wrap("name: fold-name\ndescription: >\n  one\n  two"),
  );
  await put(join(skills, "literal", "SKILL.md"), wrap("description: |-\n  one\n  two"));
  await put(
    join(skills, "nested", "SKILL.md"),
    wrap("metadata:\n  author: x\n  tags: [a, b]\ndescription: 'it''s ok' # c\nname: nested"),
  );
  await put(join(skills, "numeric", "SKILL.md"), wrap("name: 123\ndescription: d"));
  await put(join(skills, "nodesc", "SKILL.md"), wrap("description:\n  nested: x"));
  const shared = { bundledRoot: "/b", agentDir, isProjectTrusted: () => true };
  const neutral = createNeutralDefinitionSource({ ...shared, configDirName: CONFIG_DIR_NAME });
  const pi = createPiDefinitionSource({
    ...shared,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  const names = ["colon", "fold-name", "literal", "nested", "123", "numeric", "nodesc"];
  const viaPi = await pi.resolveSkills(names, cwd);
  assert.deepEqual(
    (await neutral.resolveSkills(names, cwd)).map((s) => s.name),
    viaPi.map((s) => s.name),
  );
  assert.deepEqual(
    viaPi.map((s) => s.name),
    ["fold-name", "literal", "nested", "numeric"],
  );
});

test("a symlinked duplicate of a loaded skill is dropped silently, and a long description warns but loads", async (t) => {
  const { agentDir, cwd, put } = await skillFixture(t);
  await put(join(agentDir, "skills", "dup", "SKILL.md"), skillText("dup"));
  await put(join(agentDir, "skills", "long", "SKILL.md"), skillText("long", "x".repeat(1025)));
  await mkdir(join(cwd, ".pi", "skills"), { recursive: true });
  await symlink(join(agentDir, "skills", "dup"), join(cwd, ".pi", "skills", "dup"));
  const warnings: string[] = [];
  const source = createNeutralDefinitionSource({
    bundledRoot: "/b",
    agentDir,
    configDirName: ".pi",
    isProjectTrusted: () => true,
    onWarning: (m) => warnings.push(m),
  });
  const out = await source.resolveSkills(["dup", "long"], cwd);
  assert.deepEqual(
    out.map((s) => s.name),
    ["dup", "long"],
  );
  assert.deepEqual(warnings.length, 1);
  assert.match(warnings[0]!, /description exceeds 1024 characters \(1025\). Shorten it/);
});
