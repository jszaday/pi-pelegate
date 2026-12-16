import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// scripts/lint-shell.sh on scratch scripts; skipped where shellcheck is not installed.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const hasShellcheck = spawnSync("shellcheck", ["--version"]).status === 0;

function lint(t: { after(fn: () => void): void }, body: string) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-lint-shell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "script.sh");
  writeFileSync(file, body);
  const out = spawnSync("bash", [join(repo, "scripts", "lint-shell.sh"), file], {
    encoding: "utf8",
  });
  return { status: out.status, text: out.stdout + out.stderr };
}

const skip = hasShellcheck ? false : "shellcheck is not installed";

test("lint-shell: a portable script passes", { skip }, (t) => {
  const run = lint(t, '#!/bin/sh\nset -eu\nd=$(cd -P -- "$(dirname -- "$0")" && pwd)\necho "$d"\n');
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
  ["xargs -r", "ls | xargs -r echo"],
]) {
  test(`lint-shell: rejects ${name}`, { skip }, (t) => {
    const run = lint(t, `#!/bin/bash\n${line}\n`);
    assert.equal(run.status, 1, run.text);
    assert.match(run.text, /script\.sh:2:/);
  });
}

test(
  "lint-shell: portable-ok and comments exempt a line, sed -i.bak is portable",
  { skip },
  (t) => {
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
  },
);

test("lint-shell: shellcheck findings fail it", { skip }, (t) => {
  const run = lint(t, "#!/bin/bash\nrm $1\n");
  assert.equal(run.status, 1, run.text);
});

test("lint-shell: a POSIX sh file is held to POSIX sh", { skip }, (t) => {
  const run = lint(t, "#!/bin/sh\n[[ -n x ]] && echo hi\n");
  assert.equal(run.status, 1, run.text);
});
