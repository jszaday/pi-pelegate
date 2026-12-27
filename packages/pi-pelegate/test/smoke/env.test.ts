// The smoke harness's isolation guard (scripts/smoke/env.ts). Runs by default: it starts no
// process, it only checks that a leaked socket or variable is refused.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveHcEndpoint } from "@jszaday/pelegate/backend/hc-endpoint";
import { useShortTmpdir } from "@jszaday/pelegate/testing/short-root";
import { SMOKE } from "../../scripts/smoke/config.ts";
import { assertIsolated, isolatedEnv, pruneKeptRuns, socketFor } from "../../scripts/smoke/env.ts";

const parent = {
  HC_TERMINAL_SOCKET: "/run/user/1000/herdr-core/default.sock",
  HC_TERMINAL_ID: "t2",
  HC_SCOPE: "x",
  XDG_RUNTIME_DIR: "/run/user/1000",
  PELEGATE_MAILBOX: "/somewhere",
  PATH: "/usr/bin",
};

test("isolatedEnv removes inherited hc and pelegate variables and puts the socket in temp", (t) => {
  useShortTmpdir(t);
  const iso = isolatedEnv(parent, 1000);
  t.after(() => rmSync(iso.dirs.base, { recursive: true, force: true }));
  for (const name of [
    "HC_TERMINAL_SOCKET",
    "HC_TERMINAL_ID",
    "HC_SCOPE",
    "HC_SOCKET",
    "PELEGATE_MAILBOX",
  ])
    assert.equal(iso.env[name], undefined, name);
  assert.equal(iso.env.PATH, "/usr/bin");
  assert.equal(iso.env.PELEGATE_TEST, "1");
  assert.ok(iso.socket.startsWith(`${iso.dirs.base}/run/herdr-core/pelegate-smoke-`), iso.socket);
  assert.equal(socketFor(iso.env), iso.socket);
});

test("#58: isolatedEnv drops the caller's PI_BG_LEFTOVERS, so the scenario sees pelegate's default", (t) => {
  useShortTmpdir(t);
  const iso = isolatedEnv({ ...parent, PI_BG_LEFTOVERS: "report" }, 1000);
  t.after(() => rmSync(iso.dirs.base, { recursive: true, force: true }));
  assert.equal(iso.env.PI_BG_LEFTOVERS, undefined);
});

test("assertIsolated refuses each leak with a cause and an action", (t) => {
  useShortTmpdir(t);
  const iso = isolatedEnv(parent, 1000);
  t.after(() => rmSync(iso.dirs.base, { recursive: true, force: true }));
  const refuse = (env: NodeJS.ProcessEnv, pattern: RegExp, from: NodeJS.ProcessEnv = parent) =>
    assert.throws(() => assertIsolated(env, iso.dirs.base, from, 1000), pattern);
  // Positive control: the env as built passes.
  assert.equal(assertIsolated(iso.env, iso.dirs.base, parent, 1000), iso.socket);
  refuse(
    { ...iso.env, HC_TERMINAL_SOCKET: parent.HC_TERMINAL_SOCKET },
    /HC_TERMINAL_SOCKET is still set.*remove it/,
  );
  refuse({ ...iso.env, HC_SOCKET: "/tmp/x.sock" }, /HC_SOCKET is still set/);
  refuse({ ...iso.env, PELEGATE_DEPTH: "1" }, /PELEGATE_DEPTH is set.*unset it/);
  refuse({ ...iso.env, HC_SESSION: "default" }, /lacks the pelegate-smoke- prefix/);
  refuse(
    { ...iso.env, XDG_RUNTIME_DIR: "/run/user/1000" },
    /XDG_RUNTIME_DIR=.*not inside the temp base/,
  );
  refuse(
    { ...iso.env, PI_CODING_AGENT_DIR: "/home/u/.pi/agent" },
    /PI_CODING_AGENT_DIR=.*not inside/,
  );
  // A base that contains the user's real directory still trips the /run/user check.
  assert.throws(
    () =>
      assertIsolated(
        {
          ...iso.env,
          XDG_RUNTIME_DIR: "/run/user/1000",
          XDG_STATE_HOME: "/run/user/1000/s",
          XDG_CONFIG_HOME: "/run/user/1000/c",
          XDG_DATA_HOME: "/run/user/1000/d",
          PI_CODING_AGENT_DIR: "/run/user/1000/a",
        },
        "/run/user",
        {},
        1000,
      ),
    /user's real herdr-core directory/,
  );
  // The same socket as one the parent env names.
  refuse(iso.env, /equals the inherited socket/, { HC_SOCKET: iso.socket });
  // Too long for sun_path.
  const long = `${iso.dirs.base}/${"x".repeat(120)}`;
  assert.throws(
    () => assertIsolated({ ...iso.env, XDG_RUNTIME_DIR: long }, iso.dirs.base, parent, 1000),
    /holds at most \d+; .*set TMPDIR to a shorter directory/s,
  );
});

// #325: the guard's socket-path limit is hc-endpoint's, not a second constant. Probe the exact
// boundary on this platform: the longest session name hc-endpoint accepts passes the guard, one
// byte more is refused by both.
test("assertIsolated and hc-endpoint accept and refuse the same socket path lengths", (t) => {
  useShortTmpdir(t);
  const iso = isolatedEnv(parent, 1000);
  t.after(() => rmSync(iso.dirs.base, { recursive: true, force: true }));
  const fs = {
    readText: () => undefined,
    isDir: () => false,
    realpath: () => undefined,
  };
  const accepts = (socket: string): boolean => {
    try {
      resolveHcEndpoint(
        {
          env: { HC_SOCKET: socket },
          socketPathSetting: "",
          uid: 1000,
          platform: process.platform,
        },
        fs,
      );
      return true;
    } catch {
      return false;
    }
  };
  const withSession = (n: number): NodeJS.ProcessEnv => ({
    ...iso.env,
    HC_SESSION: `pelegate-smoke-${"x".repeat(n)}`,
  });
  let n = 0;
  while (accepts(socketFor(withSession(n + 1)))) n += 1;
  assert.ok(n > 0, "the temp base leaves room for a session name");
  const ok = withSession(n);
  assert.equal(assertIsolated(ok, iso.dirs.base, parent, 1000), socketFor(ok));
  assert.throws(
    () => assertIsolated(withSession(n + 1), iso.dirs.base, parent, 1000),
    /holds at most \d+/,
  );
});

// #225: a failed run keeps its (very large) temp base, so repeated failures filled a tmpfs.
test("pruneKeptRuns keeps the newest bases, spares young and foreign entries, and names what it removed", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "pelegate-prune-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const now = Date.now();
  const hour = 3_600_000;
  const base = (name: string, ageMs: number): string => {
    const path = join(tmp, name);
    mkdirSync(path);
    writeFileSync(join(path, "file"), "x");
    utimesSync(path, (now - ageMs) / 1000, (now - ageMs) / 1000);
    return path;
  };
  const p = SMOKE.tmpPrefix;
  const old = [
    base(`${p}aaaaaa`, 5 * hour),
    base(`${p}bbbbbb`, 4 * hour),
    base(`${p}cccccc`, 3 * hour),
  ];
  const newest = base(`${p}dddddd`, 2 * hour);
  const young = base(`${p}eeeeee`, 1000);
  const lookalike = base(`${p}notabase-longer`, 9 * hour);
  const other = base("other-dir", 9 * hour);
  writeFileSync(join(tmp, `${p}ffffff`), "a file, not a directory");
  symlinkSync(other, join(tmp, `${p}gggggg`));
  const uid = process.getuid?.() ?? 0;

  // Negative control: nothing is removed while the count is within the keep limit.
  assert.deepEqual(pruneKeptRuns(tmp, 4, hour / 2, now, uid), []);
  for (const path of [...old, newest, young]) assert.ok(existsSync(path), path);

  const removed = pruneKeptRuns(tmp, 2, hour / 2, now, uid);
  assert.deepEqual(removed.sort(), [old[0]!, old[1]!].sort(), "the two oldest beyond the newest 2");
  assert.equal(existsSync(old[0]!) || existsSync(old[1]!), false);
  for (const path of [
    old[2]!,
    newest,
    young,
    lookalike,
    other,
    join(tmp, `${p}ffffff`),
    join(tmp, `${p}gggggg`),
  ])
    assert.ok(existsSync(path), `${path} is left alone`);
  // Another user's directory is never removed.
  assert.deepEqual(pruneKeptRuns(tmp, 0, hour / 2, now, uid + 1), []);
});

test("the smoke keeps a bounded number of failed runs, and a young base is older than a run lasts", () => {
  assert.ok(SMOKE.keepFailedRuns >= 1);
  assert.ok(SMOKE.pruneMinAgeMs > SMOKE.timeouts.totalMs, "a run in progress is never pruned");
});
