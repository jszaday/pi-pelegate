import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir, resolveHookSession, resolveName, resolveSession } from "./config.ts";

const HOME = "/home/someone";

test("agent dir: PI_CODING_AGENT_DIR, a leading ~ expanded, else ~/.pi/agent", () => {
  assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "/data/pi" }, HOME), "/data/pi");
  assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "~/x/y" }, HOME), join(HOME, "x/y"));
  assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "~" }, HOME), HOME);
  assert.equal(resolveAgentDir({}, HOME), join(HOME, ".pi", "agent"));
  assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "" }, HOME), join(HOME, ".pi", "agent"));
});

test("agent dir matches pi's getAgentDir() so the CLI and the extension share a data root", (t) => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  });
  for (const value of ["/data/pi", "~/pi-agent", "~", undefined]) {
    if (value === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = value;
    assert.equal(
      resolveAgentDir(process.env, homedir()),
      getAgentDir(),
      `PI_CODING_AGENT_DIR=${value}`,
    );
  }
  // The comparison can fail: a different directory is not pi's.
  assert.notEqual(resolveAgentDir({ PI_CODING_AGENT_DIR: "/elsewhere" }, homedir()), getAgentDir());
});

test("session id prefers PELEGATE_CLI_SESSION_ID over CLAUDE_CODE_SESSION_ID", () => {
  assert.deepEqual(
    resolveSession({ PELEGATE_CLI_SESSION_ID: "mine", CLAUDE_CODE_SESSION_ID: "claude" }),
    { ok: true, value: { sessionId: "mine", host: "cli" } },
  );
  assert.deepEqual(resolveSession({ CLAUDE_CODE_SESSION_ID: "claude" }), {
    ok: true,
    value: { sessionId: "claude", host: "claude" },
  });
});

test("no session id is an error that names the cause and the action, never a pid fallback", () => {
  for (const env of [{}, { PELEGATE_CLI_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "" }]) {
    const r = resolveSession(env);
    assert.ok(!r.ok);
    assert.match(r.message, /PELEGATE_CLI_SESSION_ID/);
    assert.match(r.message, /Action: export PELEGATE_CLI_SESSION_ID/);
  }
});

test("name: PELEGATE_CLI_NAME, else <host>-<terminal>, <host>-nohc outside hc", () => {
  assert.equal(resolveName({ PELEGATE_CLI_NAME: "scout" }, "claude", "t3"), "scout");
  assert.equal(resolveName({}, "claude", "t3"), "claude-t3");
  assert.equal(resolveName({}, "cli", "t3"), "cli-t3");
  assert.equal(resolveName({}, "cli", undefined), "cli-nohc");
  assert.equal(resolveName({ PELEGATE_CLI_NAME: "" }, "cli", "t1"), "cli-t1");
});

test("the hook session id comes from the stdin payload first, then the environment", () => {
  const env = { PELEGATE_CLI_SESSION_ID: "mine", CLAUDE_CODE_SESSION_ID: "env-claude" };
  assert.deepEqual(resolveHookSession(env, "stdin-id"), {
    ok: true,
    value: { sessionId: "stdin-id", host: "claude" },
  });
  assert.deepEqual(resolveHookSession(env, undefined), resolveSession(env));
  assert.deepEqual(resolveHookSession({ CLAUDE_CODE_SESSION_ID: "env-claude" }, undefined), {
    ok: true,
    value: { sessionId: "env-claude", host: "claude" },
  });
  assert.equal(resolveHookSession({}, undefined).ok, false);
});
