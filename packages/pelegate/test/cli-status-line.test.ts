// `pelegate status-line` as Claude Code runs it: the real entry point in a fresh process, with a
// status line payload on stdin and the width in COLUMNS.

import assert from "node:assert/strict";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ownerViewPath } from "../src/adapters/claude-owner-view.ts";
import { pelegate } from "./support/cli-process.ts";
import { shortRoot } from "./support/short-root.ts";

const SESSION = "0b8f3c1e-5d0a-4c55-9d0e-6f1f1f0a7a11";
const TERMINAL = { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/run/hc.sock" };

/** A status line payload with the fields Claude Code documents. */
const payload = (sessionId = SESSION) =>
  JSON.stringify({
    session_id: sessionId,
    transcript_path: "/home/user/.claude/projects/p/transcript.jsonl",
    cwd: "/home/user/project",
    model: { id: "claude-haiku-5-5", display_name: "Haiku" },
    workspace: {
      current_dir: "/home/user/project",
      project_dir: "/home/user/project",
      added_dirs: [],
    },
    version: "2.1.332",
    cost: { total_cost_usd: 0.01, total_duration_ms: 45000 },
    context_window: { context_window_size: 200000, used_percentage: 8 },
    exceeds_200k_tokens: false,
  });

function published(t: TestContext, env: Record<string, string>, agents: object[], patch = {}) {
  const dir = shortRoot(t);
  const path = ownerViewPath({ dataRoot: dir, host: hostname(), env, sessionId: SESSION });
  mkdirSync(dirname(path), { recursive: true });
  const view = { version: 1, pid: process.pid, refreshMs: 30000, maxAgents: 6, agents, ...patch };
  writeFileSync(path, JSON.stringify(view));
  return { dir, path };
}
const kid = { label: "kid", state: "working", startedAt: 1 };
const outcome = (r: ReturnType<typeof pelegate>) => [r.status, String(r.stdout), String(r.stderr)];

test("prints the session's agents on one line, and loads and writes nothing else", (t) => {
  const { dir } = published(t, TERMINAL, [
    { label: "docs", state: "working" },
    { label: "api", state: "lost" },
    { label: "db", state: "blocked" },
  ]);
  const before = readdirSync(dir, { recursive: true, encoding: "utf8" });
  const run = (columns: string) =>
    pelegate(t, ["status-line"], {
      dir,
      env: { ...TERMINAL, COLUMNS: columns },
      // After /clear Claude Code passes a new session id; the terminal is still the same.
      input: payload("5a2f9f8e-0000-4000-8000-000000000001"),
    });
  const r = run("120");
  assert.deepEqual(outcome(r), [0, "api lost · db blocked · docs working\n", ""]);
  assert.deepEqual(
    readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      (name) => !before.includes(name),
    ),
    ["modules"],
    "only the test's own record of loaded modules is new",
  );
  for (const heavy of [/^settings\//, /^backend\//, /^services\//, /mailbox/, /typebox/])
    assert.deepEqual(
      r.loaded.filter((module) => heavy.test(String(module))),
      [],
      String(heavy),
    );
  assert.deepEqual(outcome(run("39")), [0, "api lost · +2: 1 blocked, 1 working\n", ""]);
});

test("outside hc the session id on stdin finds the owner, and another session shows nothing", (t) => {
  const { dir } = published(t, {}, [kid]);
  const run = (session: string, explicit = "") =>
    outcome(
      pelegate(t, ["status-line"], {
        dir,
        env: { PELEGATE_CLI_SESSION_ID: explicit },
        input: payload(session),
      }),
    );
  assert.match(String(run(SESSION)[1]), /^kid working \d+h \d+m\n$/);
  assert.deepEqual(run("other"), [0, "", ""]);
  // The MCP server prefers PELEGATE_CLI_SESSION_ID, so the command does too.
  assert.match(String(run("other", SESSION)[1]), /^kid working/);
  assert.deepEqual(run(SESSION, "other"), [0, "", ""]);
});

test("with nothing to show, or a file it cannot use, it prints nothing and exits 0", (t) => {
  const nothing = [0, "", ""];
  const run = (dir: string, input = payload(), env = {}) =>
    outcome(
      pelegate(t, ["status-line"], {
        dir,
        input,
        env: { PELEGATE_CLI_SESSION_ID: SESSION, ...env },
      }),
    );
  const empty = shortRoot(t);
  for (const input of [payload(), "", "not json", '{"session_id":7}'])
    assert.deepEqual(run(empty, input), nothing, input);
  assert.deepEqual(run(published(t, {}, []).dir), nothing);
  assert.match(String(run(published(t, {}, [kid]).dir)[1]), /^kid/, "control");
  const old = published(t, {}, [kid]);
  utimesSync(old.path, 1, 1);
  assert.deepEqual(run(old.dir), nothing, "nobody renews it, though its process id is in use");
  assert.equal(pelegate(t, ["status-line", "--nope"]).status, 64, "a usage error is not silent");
  assert.deepEqual(
    run(published(t, {}, [kid], { pid: 2 ** 30 }).dir),
    nothing,
    "its owner is gone",
  );
  assert.deepEqual(run(published(t, {}, [{ ...kid, label: "\x1b[31mred" }]).dir), nothing);
  // Something else stands where the directory belongs: a read error, silent unless asked for.
  writeFileSync(join(empty, "owner-view"), "");
  assert.deepEqual(run(empty), nothing);
  const debug = (dir: string) => run(dir, payload(), { PELEGATE_CLI_DEBUG: "1" });
  assert.deepEqual(debug(empty).slice(0, 2), [0, ""]);
  assert.match(String(debug(empty)[2]), /^pelegate status-line: (?!nothing to show)/);
  assert.match(
    String(debug(shortRoot(t))[2]),
    /^pelegate status-line: nothing to show: .*owner-view/,
  );
});
