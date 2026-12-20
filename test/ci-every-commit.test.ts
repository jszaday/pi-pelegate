import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// scripts/ci-every-commit.sh against scratch git repositories, with a fake gate.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (cwd: string, ...args: string[]) => {
  const out = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
};

/** A scratch repository whose commits each write `gate.txt` with the given content (the fake gate reads it). */
function seriesOf(t: { after(fn: () => void): void }, contents: string[]) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-every-commit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  const shas: string[] = [];
  for (const [i, content] of contents.entries()) {
    writeFileSync(join(root, "gate.txt"), content);
    writeFileSync(join(root, "n.txt"), String(i)); // so that equal gate contents still make a commit
    git(root, "add", "gate.txt", "n.txt");
    git(root, "commit", "-q", "-m", `commit ${i}`);
    shas.push(git(root, "rev-parse", "HEAD"));
  }
  return { root, shas };
}

function everyCommit(root: string, base: string, head: string, env: Record<string, string> = {}) {
  const out = spawnSync("bash", [join(repo, "scripts", "ci-every-commit.sh")], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      BASE_SHA: base,
      BASE_REF: "", // not inherited from an outer run of this script
      HEAD_SHA: head,
      GATE_CMD: "grep -qx ok gate.txt",
      INSTALL_CMD: "true",
      GITHUB_STEP_SUMMARY: "",
      ...env,
    },
  });
  return { status: out.status, text: out.stdout + out.stderr };
}

test("every-commit gate: a failing middle commit fails the job and is named", (t) => {
  const { root, shas } = seriesOf(t, ["ok", "ok", "broken", "ok", "ok"]);
  const run = everyCommit(root, shas[0], shas[4]);
  assert.equal(run.status, 1, run.text);
  assert.ok(run.text.includes(shas[2]), run.text);
  assert.ok(!run.text.includes(`Gate fails at an earlier commit::${shas[1]}`), run.text);
});

test("every-commit gate: a failed install names the commit and later commits are still gated", (t) => {
  // The fake install and gate both read gate.txt, so the first commit of the range fails to install.
  const { root, shas } = seriesOf(t, ["ok", "broken", "ok", "ok"]);
  const run = everyCommit(root, shas[0], shas[3], { INSTALL_CMD: "grep -qx ok gate.txt" });
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, new RegExp(`install fails at ${shas[1]}`));
  assert.ok(run.text.includes(`gate passed at ${shas[2]}`), run.text);
});

test("every-commit gate: the range starts at the base branch's current tip, not a stale base commit", (t) => {
  // main moved on with a commit that fails the gate; the PR (shas 2 to 4) was rebased onto it.
  const { root, shas } = seriesOf(t, ["ok", "broken", "ok", "ok", "ok"]);
  git(root, "update-ref", "refs/remotes/origin/main", shas[1]);
  const stale = everyCommit(root, shas[0], shas[4]);
  assert.equal(
    stale.status,
    1,
    "control: from the stale base the base branch's own commit is checked",
  );
  const run = everyCommit(root, shas[0], shas[4], { BASE_REF: "main" });
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /all 2 earlier commits pass/);
});

test("every-commit gate: a BASE_REF that is not fetched names the fix", (t) => {
  const { root, shas } = seriesOf(t, ["ok", "ok", "ok"]);
  const run = everyCommit(root, shas[0], shas[2], { BASE_REF: "nope" });
  assert.equal(run.status, 2, run.text);
  assert.match(run.text, /origin\/nope is not fetched/);
});

for (const [command, message] of [
  ["rev-list", /could not enumerate commits/],
  ["ls-tree", /could not enumerate manifests/],
] as const) {
  test(`every-commit gate: failed ${command} fails the job`, (t) => {
    const { root, shas } = seriesOf(t, ["ok", "ok", "broken"]);
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = ${command} ]; then exit 42; fi\nPATH="$ORIGINAL_PATH" exec git "$@"\n`,
      { mode: 0o755 },
    );
    const run = everyCommit(root, shas[0], shas[2], {
      PATH: `${bin}:${process.env.PATH}`,
      ORIGINAL_PATH: process.env.PATH ?? "",
    });
    assert.equal(run.status, 2, run.text);
    assert.match(run.text, message);
  });
}

test("every-commit gate: an empty commit range fails the job", (t) => {
  const { root, shas } = seriesOf(t, ["ok"]);
  const run = everyCommit(root, shas[0], shas[0]);
  assert.equal(run.status, 2, run.text);
  assert.match(run.text, /no commits in the pull request/);
});

test("every-commit gate: a series that passes at every commit passes", (t) => {
  const { root, shas } = seriesOf(t, ["ok", "ok", "ok", "ok"]);
  const run = everyCommit(root, shas[0], shas[3]);
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /all 2 earlier commits pass/);
});

test("every-commit gate: the tip is left to the validate job and a single commit is skipped", (t) => {
  const { root, shas } = seriesOf(t, ["ok", "ok", "broken"]);
  assert.equal(everyCommit(root, shas[0], shas[2]).status, 0, "a broken tip is not this job's");
  const single = everyCommit(root, shas[0], shas[1]);
  assert.equal(single.status, 0);
  assert.match(single.text, /1 commit in the pull request/);
});

test("every-commit gate: a series over the cap is reported and skipped, not failed", (t) => {
  const { root, shas } = seriesOf(t, ["ok", "broken", "ok", "ok"]);
  const run = everyCommit(root, shas[0], shas[3], { EVERY_COMMIT_MAX: "2" });
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /3 commits exceed the cap of 2/);
});

test("every-commit gate: a missing base names the variable to set", (t) => {
  const { root } = seriesOf(t, ["ok"]);
  const out = spawnSync("bash", [join(repo, "scripts", "ci-every-commit.sh")], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  });
  assert.equal(out.status === 0, false);
  assert.match(out.stderr, /BASE_SHA is not set/);
});
