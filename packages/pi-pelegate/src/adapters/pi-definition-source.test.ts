import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { createDefinitionCatalog } from "@jszaday/pelegate/definitions/catalog";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import {
  createPiDefinitionSource,
  type PiDefinitionSourceOptions,
} from "./pi-definition-source.ts";

const skill = (name: string, filePath: string) => ({ name, filePath }) as unknown as Skill;

async function setup(t: TestContext, overrides: Partial<PiDefinitionSourceOptions> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pelegate-src-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  await mkdir(agentDir, { recursive: true });
  const trust = { trusted: true };
  const source = createPiDefinitionSource({
    bundledRoot: join(dir, "bundled"),
    agentDir,
    isProjectTrusted: () => trust.trusted,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
    ...overrides,
  });
  return { dir, agentDir, trust, source };
}

test("roots: bundled, pelegate global under the agent dir, project only when trusted", async (t) => {
  const { dir, agentDir, trust, source } = await setup(t);
  assert.deepEqual(source.roots("/work/app"), {
    builtin: join(dir, "bundled"),
    global: join(agentDir, "pelegate", "agents"),
    project: join("/work/app", ".pi", "pelegate", "agents"),
  });
  trust.trusted = false;
  assert.equal("project" in source.roots("/work/app"), false);
  assert.deepEqual(source.legacyGlobalRoots(), [join(agentDir, "agents")]);
});

test("resolveSkills returns pi's paths in request order and leaves unknown names out", async (t) => {
  const calls: unknown[] = [];
  const { source, agentDir } = await setup(t, {
    deps: {
      loadSkills: (options) => {
        calls.push(options);
        return {
          skills: [skill("b", "/s/b/SKILL.md"), skill("a", "/s/a/SKILL.md")],
          diagnostics: [],
        };
      },
    },
  });
  assert.deepEqual(await source.resolveSkills(["a", "ghost", "b"], "/work"), [
    { name: "a", path: "/s/a/SKILL.md" },
    { name: "b", path: "/s/b/SKILL.md" },
  ]);
  assert.deepEqual(calls, [{ cwd: "/work", agentDir, skillPaths: [], includeDefaults: true }]);
  assert.deepEqual(await source.resolveSkills([], "/work"), []);
  assert.equal(calls.length, 1);
});

// pi's own loader reads `<cwd>/.pi/skills` whatever the trust.
test("a project's skills resolve only where the project is trusted", async (t) => {
  for (const trusted of [false, true]) {
    const { dir, agentDir, trust, source } = await setup(t);
    trust.trusted = trusted;
    const work = join(dir, "work");
    for (const [root, name] of [
      [join(agentDir, "skills"), "mine"],
      [join(work, ".pi", "skills"), "theirs"],
    ] as const) {
      await mkdir(join(root, name), { recursive: true });
      await writeFile(
        join(root, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name}\n---\nText.\n`,
      );
    }
    const found = await source.resolveSkills(["mine", "theirs"], work);
    assert.deepEqual(
      found.map((entry) => entry.name),
      trusted ? ["mine", "theirs"] : ["mine"],
    );
  }
});

test("context files are classified global, project or ancestor by the git root", async (t) => {
  const { dir, agentDir, source: _unused } = await setup(t);
  const repo = join(dir, "repo");
  const app = join(repo, "app");
  await mkdir(app, { recursive: true });
  const files = [
    { path: join(agentDir, "AGENTS.md"), content: "" },
    { path: join(dir, "AGENTS.md"), content: "" },
    { path: join(repo, "AGENTS.md"), content: "" },
    { path: join(app, "AGENTS.md"), content: "" },
  ];
  const { source } = await setup(t, {
    agentDir,
    deps: {
      loadProjectContextFiles: () => files,
      // `git rev-parse --show-cdup` from repo/app prints "../".
      gitShowCdup: async () => "../\n",
    },
  });
  assert.deepEqual(await source.loadContextFiles(app), [
    { path: files[0]!.path, kind: "global" },
    { path: files[1]!.path, kind: "ancestor" },
    { path: files[2]!.path, kind: "project" },
    { path: files[3]!.path, kind: "project" },
  ]);
});

test("outside git the working directory is the project root; symlinked directories use their target", async (t) => {
  const { dir, agentDir } = await setup(t);
  const work = join(dir, "work");
  const elsewhere = join(dir, "elsewhere");
  await mkdir(work, { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  await symlink(elsewhere, join(work, "link"));
  const files = [
    { path: join(dir, "AGENTS.md"), content: "" },
    { path: join(work, "link", "AGENTS.md"), content: "" },
    { path: join(work, "AGENTS.md"), content: "" },
  ];
  const { source } = await setup(t, {
    agentDir,
    deps: { loadProjectContextFiles: () => files, gitShowCdup: async () => "" },
  });
  const kinds = (await source.loadContextFiles(work)).map((f) => f.kind);
  // The symlink resolves outside `work`, so it is an ancestor-level file, not a project file.
  assert.deepEqual(kinds, ["ancestor", "ancestor", "project"]);
});

test("a git failure surfaces its cause and the action", async (t) => {
  const { dir } = await setup(t);
  const { source } = await setup(t, {
    deps: {
      loadProjectContextFiles: () => [],
      gitShowCdup: async () => {
        throw new Error(
          "Cannot resolve the project root of x: boom. Check that git works in that directory",
        );
      },
    },
  });
  await assert.rejects(
    source.loadContextFiles(dir),
    /Cannot resolve the project root.*Check that git works/,
  );
});

test("the real git probe treats a non-repository as the project root", async (t) => {
  const { dir, agentDir } = await setup(t);
  const { source } = await setup(t, {
    agentDir,
    deps: { loadProjectContextFiles: () => [{ path: join(dir, "AGENTS.md"), content: "" }] },
  });
  const work = join(dir, "plain");
  await mkdir(work, { recursive: true });
  // tmpdir() is not inside a git repository, so the cwd itself is the project root and
  // the parent's file is an ancestor file.
  assert.deepEqual(
    (await source.loadContextFiles(work)).map((f) => f.kind),
    ["ancestor"],
  );
});

test("the adapter satisfies the catalog's options and an untrusted project stays invisible", async (t) => {
  const { dir, agentDir, trust, source } = await setup(t);
  const project = join(dir, "work", ".pi", "pelegate", "agents");
  await mkdir(project, { recursive: true });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(project, "p.md"), "---\nname: p\n---\n");
  const catalog = createDefinitionCatalog({
    source,
    parseFrontmatter: source.parseFrontmatter,
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
    extraGlobalRoots: () => source.legacyGlobalRoots(),
    loadContextFiles: (cwd) => source.loadContextFiles(cwd),
  });
  assert.equal((await catalog.get("p", join(dir, "work")))?.origin, "project");
  trust.trusted = false;
  assert.equal(await catalog.get("p", join(dir, "work")), undefined);
  // herdsman's old location is searched.
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await writeFile(join(agentDir, "agents", "old.md"), "---\nname: old\n---\n");
  assert.equal((await catalog.get("old", dir))?.origin, "global");
});
