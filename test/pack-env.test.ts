import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { shortWorkDir, withoutAgentContext } from "../scripts/pack-env.ts";

test("withoutAgentContext removes PELEGATE_* and HC_* and keeps the rest", () => {
  const scrubbed = withoutAgentContext({
    PELEGATE_MAILBOX: "/x",
    PELEGATE_CHILD: "1",
    HC_SOCKET: "/s",
    HC_TERMINAL_ID: "t",
    PATH: "/usr/bin",
    HCX: "kept",
    MY_PELEGATE_X: "kept",
  });
  assert.deepEqual(scrubbed, { PATH: "/usr/bin", HCX: "kept", MY_PELEGATE_X: "kept" });
});

test("withoutAgentContext does not modify its argument; negative control", () => {
  const env = { PELEGATE_MAILBOX: "/x" };
  withoutAgentContext(env);
  assert.equal(env.PELEGATE_MAILBOX, "/x");
});

function scratch(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pe-")));
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("shortWorkDir returns the real path of a symlinked base", (t) => {
  const dir = scratch(t);
  const real = join(dir, "real");
  mkdirSync(real);
  const link = join(dir, "link");
  symlinkSync(real, link);
  const work = shortWorkDir("w-", [`${link}/`]);
  assert.ok(work.startsWith(`${real}/w-`), work);
  assert.equal(work, realpathSync(work));
});

test("shortWorkDir skips a missing base and uses the next", (t) => {
  const dir = scratch(t);
  const work = shortWorkDir("w-", [join(dir, "missing"), dir]);
  assert.ok(work.startsWith(`${dir}/w-`), work);
});

test("shortWorkDir skips an unwritable base and uses the next", (t) => {
  if (process.getuid?.() === 0) return t.skip("root can write to a read-only directory");
  const dir = scratch(t);
  const locked = join(dir, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  const work = shortWorkDir("w-", [locked, dir]);
  assert.ok(work.startsWith(`${dir}/w-`), work);
});

test("shortWorkDir names every candidate with its cause, and an action, when none works", (t) => {
  const dir = scratch(t);
  assert.throws(
    () => shortWorkDir("w-", [join(dir, "a"), join(dir, "b")]),
    (error: Error) =>
      /a: .*ENOENT/.test(error.message) &&
      /b: .*ENOENT/.test(error.message) &&
      /Action: make \/tmp writable, or set TMPDIR/.test(error.message),
  );
});

test("shortWorkDir defaults to /tmp even when TMPDIR names another directory", (t) => {
  let tmp: string;
  try {
    tmp = realpathSync("/tmp");
  } catch {
    return t.skip("/tmp does not exist on this host");
  }
  const dir = scratch(t);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  });
  const work = shortWorkDir("pe-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  assert.ok(work.startsWith(`${tmp}/pe-`), work);
});
