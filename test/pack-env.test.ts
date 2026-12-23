import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { shortBase, withoutAgentContext } from "../scripts/pack-env.ts";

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

test("shortBase is a real path, short enough for a socket, even under a symlinked or long TMPDIR", (t) => {
  const before = process.env.TMPDIR;
  const real = realpathSync(mkdtempSync(join(tmpdir(), "pe-")));
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(real, { recursive: true, force: true });
  });
  const long = join(real, "a".repeat(80));
  mkdirSync(long);
  const link = join(real, "link");
  symlinkSync(long, link);
  process.env.TMPDIR = `${link}/`;
  const base = shortBase();
  assert.equal(base, realpathSync(base), "a real path");
  assert.ok(base.length < 20, `short: ${base}`);
});
