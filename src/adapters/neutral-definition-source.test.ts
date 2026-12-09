import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { createDefinitionCatalog } from "../definitions/catalog.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { createNeutralDefinitionSource } from "./neutral-definition-source.ts";
import { parseNeutralFrontmatter } from "./neutral-frontmatter.ts";
import { createPiDefinitionSource } from "./pi-definition-source.ts";

const BUNDLED = fileURLToPath(new URL("../definitions/agents", import.meta.url));

test("every bundled definition parses to what pi's parser yields", async () => {
  const files = (await readdir(BUNDLED)).filter((name) => name.endsWith(".md"));
  assert.ok(files.length >= 7);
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

test("malformed frontmatter fails with the line, field and an action", () => {
  const cases: [string, RegExp][] = [
    ["name: a\nname: b", /line 3 field name: the field appears twice. Delete/],
    [
      "name: a\ntools: [read, bash",
      /line 3 field tools: the \[ list is not closed.*Add the closing/,
    ],
    ['name: "open', /line 2 field name: a double-quoted string is not closed/],
    ["name: a\nmodel: x: y", /line 3 field model: the value "x: y" is not supported/],
    ["name: a\ncontext:\n  deep: 1", /line 3 field context: a nested mapping.*not supported/],
    ["  name: a", /line 2 field \(none\): cannot read "name: a"/],
    ["name: a\ntools: [a, , b]", /line 3 field tools: the list has an empty item/],
    ["name: a\ntools: [[a]]", /line 3 field tools: nested lists/],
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

test("an untrusted project contributes no root, and skills resolve to none with a named warning", async () => {
  const warnings: string[] = [];
  const source = createNeutralDefinitionSource({
    bundledRoot: "/b",
    agentDir: "/a",
    configDirName: ".pi",
    isProjectTrusted: () => false,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal("project" in source.roots("/w"), false);
  assert.deepEqual(await source.resolveSkills([], "/w"), []);
  assert.equal(warnings.length, 0);
  assert.deepEqual(await source.resolveSkills(["s1", "s2"], "/w"), []);
  assert.match(warnings[0]!, /Skills s1, s2 cannot be resolved outside pi.*remove skills/);
});

test("a definition that lists skills fails its launch plan under the neutral source", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-neutral-skill-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "agent", "pelegate", "agents");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "s.md"), "---\nname: s\nskills: [x]\n---\nBody\n");
  const source = createNeutralDefinitionSource({
    bundledRoot: join(dir, "none"),
    agentDir: join(dir, "agent"),
    configDirName: ".pi",
    isProjectTrusted: () => false,
  });
  const catalog = createDefinitionCatalog({
    source,
    parseFrontmatter: source.parseFrontmatter,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  const definition = (await catalog.get("s", dir))!;
  await assert.rejects(catalog.plan(definition, { cwd: dir }), /lists skills pi cannot find: x/);
});
