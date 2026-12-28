// Which settings files are read for a folder (#68).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { readClaudeSettings } from "./claude-settings.ts";

async function tree(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pelegate-settings-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = async (path: string, text = path) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  };
  const read = async (cwd: string, env: Record<string, string>) => {
    const result = await readClaudeSettings(join(dir, cwd), env);
    assert.ok(result.ok, JSON.stringify(result));
    return result.files.map((file) => file.text).sort();
  };
  return { dir, put, read };
}

const FILES = ["settings.json", "settings.local.json"];

test("the user's, the folder's and the repository root's settings are read", async (t) => {
  const { dir, put, read } = await tree(t);
  const wanted = ["home/.claude/settings.json"];
  for (const folder of ["repo", "repo/a/b"])
    for (const name of FILES) wanted.push(`${folder}/.claude/${name}`);
  for (const path of wanted) await put(path);
  // Neither of these applies: a folder in between, and one above the repository.
  await put("repo/a/.claude/settings.json");
  await put(".claude/settings.json");
  await mkdir(join(dir, "repo/.git"));
  assert.deepEqual(await read("repo/a/b", { HOME: join(dir, "home") }), wanted.sort());
});

test("CLAUDE_CONFIG_DIR replaces the folder in HOME", async (t) => {
  const { dir, put, read } = await tree(t);
  await put("home/.claude/settings.json");
  await put("config/settings.json");
  await mkdir(join(dir, "work"));
  const env = { HOME: join(dir, "home"), CLAUDE_CONFIG_DIR: join(dir, "config") };
  assert.deepEqual(await read("work", env), ["config/settings.json"]);
  const rel = { ...env, CLAUDE_CONFIG_DIR: relative(join(dir, "work"), join(dir, "config")) };
  assert.deepEqual(await read("work", rel), ["config/settings.json"]);
});

test("a git worktree also reads the main checkout's settings", async (t) => {
  const { dir, put, read } = await tree(t);
  await put("main/.claude/settings.local.json");
  await put("tree/.claude/settings.json");
  await put("main/.git/worktrees/tree/commondir", "../..\n");
  await put("tree/.git", `gitdir: ${join(dir, "main/.git/worktrees/tree")}\n`);
  assert.deepEqual(await read("tree", {}), [
    "main/.claude/settings.local.json",
    "tree/.claude/settings.json",
  ]);
});

test("a settings file that exists and cannot be read is reported by path", async (t) => {
  const { dir } = await tree(t);
  const path = join(dir, "work/.claude/settings.json");
  await mkdir(path, { recursive: true });
  assert.deepEqual(await readClaudeSettings(join(dir, "work"), {}), {
    ok: false,
    path,
    reason: "it is not a regular file",
  });
  await assert.rejects(readClaudeSettings(dir, {}, AbortSignal.abort()));
});
