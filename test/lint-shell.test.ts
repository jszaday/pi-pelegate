import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// scripts/lint-shell.sh on scratch scripts. Denylist tests put a stub shellcheck (always succeeds) on PATH so
// they run everywhere; tests of shellcheck's own verdict need the real one and are skipped without it.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repo, "scripts", "lint-shell.sh");
const hasShellcheck = spawnSync("shellcheck", ["--version"]).status === 0;
const skip = hasShellcheck ? false : "shellcheck is not installed";

type Cleanup = { after(fn: () => void): void };

// A directory holding a shellcheck stub that records each file it is asked to check in `checked.log`.
function stubShellcheck(t: Cleanup) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-lint-stub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "shellcheck");
  writeFileSync(
    bin,
    `#!/bin/sh\nfor a in "$@"; do case "$a" in -*) ;; *) echo "$a" >> "${dir}/checked.log" ;; esac; done\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  return {
    dir,
    checked: () => {
      try {
        return readFileSync(join(dir, "checked.log"), "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    },
  };
}

function lint(t: Cleanup, body: string, opts: { real?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-lint-shell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "script.sh");
  writeFileSync(file, body);
  const env = opts.real
    ? process.env
    : { ...process.env, PATH: `${stubShellcheck(t).dir}:${process.env.PATH}` };
  const out = spawnSync("bash", [script, file], { encoding: "utf8", env });
  return { status: out.status, text: out.stdout + out.stderr };
}

test("lint-shell: a portable script passes", { skip }, (t) => {
  const run = lint(
    t,
    '#!/bin/sh\nset -eu\nd=$(cd -P -- "$(dirname -- "$0")" && pwd)\necho "$d"\n',
    { real: true },
  );
  assert.equal(run.status, 0, run.text);
});

for (const [name, line] of [
  ["readlink -f", 'p=$(readlink -f "$0")'],
  ["sed -i without a suffix", "sed -i 's/a/b/' file"],
  ["sed -i after other arguments", "sed -e 's/a/b/' -i file"],
  ["sed -ri", "sed -ri 's/a/b/' file"],
  ["sed --in-place", "sed --in-place 's/a/b/' file"],
  ["date -d", "date -d yesterday"],
  ["grep -P", "grep -P 'a+' file"],
  ["sed -i with an empty attached suffix", "sed -i'' 's/a/b/' file"],
  ["sed -i with an empty double-quoted suffix", "sed -i\"\" 's/a/b/' file"],
  ["xargs -r", "ls | xargs -r echo"],
  ["xargs -r after -L 1", "ls | xargs -L 1 -r echo"],
  ["xargs -r after -I {}", "ls | xargs -I {} -r echo {}"],
  ["xargs -r after -n 2", "ls | xargs -n 2 -r echo"],
  ["grep -P after -e pattern", "grep -e a -P file"],
  ["sed -i continued on the next line", "sed \\\n  -i 's/a/b/' file"],
  ["sed -i after a continuation", "sed -e 's/a/b/' \\\n  -i file"],
  ["a flag after a comment that ends in a backslash", "# note \\\nsed -i 's/a/b/' file"],
]) {
  test(`lint-shell: rejects ${name}`, (t) => {
    const run = lint(t, `#!/bin/bash\n${line}\n`);
    assert.equal(run.status, 1, run.text);
    // A continued command is reported at the line it starts on.
    assert.match(
      run.text,
      name.startsWith("a flag after a comment") ? /script\.sh:3:/ : /script\.sh:2:/,
    );
  });
}

for (const [name, line] of [
  ["xargs -L 1 without -r", "ls | xargs -L 1 echo"],
  ["xargs -I {} where -r belongs to the command", "ls | xargs -I {} echo -r {}"],
  ["xargs with -r only as the command's argument", "ls | xargs echo -r"],
  ["sed -i.bak continued on the next line", "sed -i.bak \\\n  's/a/b/' file"],
  ["a comment line inside a continuation", "sed -e x \\\n# -i not a flag\nfile"],
]) {
  test(`lint-shell: accepts ${name}`, (t) => {
    const run = lint(t, `#!/bin/bash\n${line}\n`);
    assert.equal(run.status, 0, run.text);
  });
}

// Known limit, documented in scripts/lint-shell.sh: matching is textual, so a quoted argument that contains
// " -i " is flagged. The escape hatch is the portable-ok marker. Stripping quoted text instead was rejected
// because it would hide real flags in command substitutions inside double quotes.
test("lint-shell: a quoted ' -i ' is a known false positive with a portable-ok escape", (t) => {
  const flagged = lint(t, "#!/bin/bash\nsed -e 's/a/ -i /' file\n");
  assert.equal(flagged.status, 1, flagged.text);
  const marked = lint(
    t,
    "#!/bin/bash\nsed -e 's/a/ -i /' file # portable-ok: -i is text in the script\n",
  );
  assert.equal(marked.status, 0, marked.text);
});

test("lint-shell: portable-ok and comments exempt a line, sed -i.bak is portable", (t) => {
  const body = [
    "#!/bin/bash",
    "# readlink -f is only mentioned here",
    'p=$(readlink -f "$0") # portable-ok: Linux-only helper',
    "sed -i.bak 's/a/b/' file",
    'echo "$p"',
    "",
  ].join("\n");
  const run = lint(t, body);
  assert.equal(run.status, 0, run.text);
});

test("lint-shell: shellcheck findings fail it", { skip }, (t) => {
  const run = lint(t, "#!/bin/bash\nrm $1\n", { real: true });
  assert.equal(run.status, 1, run.text);
});

test("lint-shell: a POSIX sh file is held to POSIX sh", { skip }, (t) => {
  const run = lint(t, "#!/bin/sh\n[[ -n x ]] && echo hi\n", { real: true });
  assert.equal(run.status, 1, run.text);
});

// The no-argument path CI uses: discovery through `git ls-files`, by name and by shebang.
function repoRun(t: Cleanup, files: Record<string, string>) {
  const stub = stubShellcheck(t);
  const dir = mkdtempSync(join(tmpdir(), "pelegate-lint-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Run from a git hook, the parent's GIT_DIR and friends would redirect the temporary repository's git.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${stub.dir}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete env[name];
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir, env }).status, 0);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  assert.equal(spawnSync("git", ["add", "."], { cwd: dir, env }).status, 0);
  const out = spawnSync("bash", [script], { cwd: dir, env, encoding: "utf8" });
  return {
    status: out.status,
    text: out.stdout + out.stderr,
    checked: stub.checked().map((p) => p.replace(/^\.\//, "")),
  };
}

test("lint-shell: with no arguments it finds tracked .sh files and shebang-only files", (t) => {
  const run = repoRun(t, {
    "a.sh": "#!/bin/sh\necho a\n",
    "lib/b.sh": "echo no shebang, found by name\n",
    "bin/tool": "#!/usr/bin/env bash\necho tool\n",
    "bin/other": "#!/bin/zsh\necho z\n",
    "notes.txt": "echo not a script\n",
    "bin/data": "#!/usr/bin/env node\nconsole.log(1)\n",
  });
  assert.equal(run.status, 0, run.text);
  assert.deepEqual([...run.checked].sort(), ["a.sh", "bin/other", "bin/tool", "lib/b.sh"]);
  assert.match(run.text, /4 shell script\(s\) clean/);
});

test("lint-shell: discovery ignores a GIT_DIR inherited from a git hook", (t) => {
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = "/nonexistent";
  t.after(() => {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  });
  const run = repoRun(t, { "a.sh": "#!/bin/sh\necho a\n" });
  assert.equal(run.status, 0, run.text);
  assert.deepEqual(run.checked, ["a.sh"]);
});

test("lint-shell: a discovered shebang-only file is held to the denylist", (t) => {
  const run = repoRun(t, {
    "bin/tool": '#!/usr/bin/env bash\nreadlink -f "$0"\n',
  });
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /bin\/tool:2:/);
});

test("lint-shell: with no arguments and no shell scripts it exits 1 and says what to check", (t) => {
  const run = repoRun(t, { "notes.txt": "hello\n" });
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /found no shell scripts/);
});
