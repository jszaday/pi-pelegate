// The smoke harness's isolation guard (scripts/smoke/env.ts). Runs by default: it starts no
// process, it only checks that a leaked socket or variable is refused.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { assertIsolated, isolatedEnv, socketFor } from "../../scripts/smoke/env.ts";

const parent = {
  HC_TERMINAL_SOCKET: "/run/user/1000/herdr-core/default.sock",
  HC_TERMINAL_ID: "t2",
  HC_SCOPE: "x",
  XDG_RUNTIME_DIR: "/run/user/1000",
  PELEGATE_MAILBOX: "/somewhere",
  PATH: "/usr/bin",
};

test("isolatedEnv removes inherited hc and pelegate variables and puts the socket in temp", (t) => {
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

test("assertIsolated refuses each leak with a cause and an action", (t) => {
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
    /over herdr-core's 107-byte limit/,
  );
});
