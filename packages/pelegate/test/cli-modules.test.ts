// What each CLI path loads (#149). Hooks are fresh processes and an armed rewake watch stays
// resident, so a static import that drags in typebox, the stores or the owner side costs every one of
// them. These tests look at modules, not time, so they do not flake. The commands that do need the
// runtime are in cli-modules-runtime.test.ts, a file of their own because each run takes longer.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { child, pelegate } from "./support/cli-process.ts";

/** What `main.ts` imports statically: every command, help and version included, loads this. */
const ENTRY = [
  "adapters/env-reader.ts",
  "adapters/node-clock.ts",
  "cli/args.ts",
  "cli/commands.ts",
  "cli/config.ts",
  "cli/format.ts",
  "cli/help.ts",
  "cli/hook.ts",
  "cli/main.ts",
  "cli/run.ts",
  "cli/stdio.ts",
  "core/claude-launch.ts",
  "kinds/patterns.ts",
  "store/paths.ts",
];

/** What a delegated child's hook adds to it. A new entry here is paid by every hook process. */
const CHILD_HOOK = [
  ...ENTRY,
  "adapters/claude-queue.ts",
  "cli/child-hook.ts",
  "cli/child-main.ts",
  "journal/errors.ts",
  "journal/format.ts",
  "store/fs-atomic.ts",
  "store/lock.ts",
].sort();

/** Long enough for the settle wait before the first wake, short enough to fail in its own test. */
const REWAKE = ["hook", "rewake", "--timeout-ms", "2000"];
const STOP_INPUT = JSON.stringify({ session_id: "claude-1", last_assistant_message: "done" });

test("a child's `hook stop` records the turn with the queue modules alone", (t) => {
  const c = child(t);
  const r = pelegate(t, ["hook", "stop"], { ...c, input: STOP_INPUT });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.deepEqual(
    c.queues.settled.list().map((e) => [e.value.sessionId, e.value.finalText]),
    [["claude-1", "done"]],
  );
  assert.deepEqual(r.loaded, CHILD_HOOK);
});

test("a child's `hook rewake` delivers and exits 2 with the queue modules alone", (t) => {
  const c = child(t);
  c.queues.injections.append({ text: "please look", mode: "prompt", at: 0 });
  writeFileSync(join(c.mailbox, "claude-tools-listed"), "");
  const r = pelegate(t, REWAKE, c);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^pelegate: delivered message [0-9a-f]+ follows[^\n]*\nplease look\n$/);
  assert.deepEqual(r.loaded, CHILD_HOOK);
});

test("a child's hook does not depend on settings or an hc endpoint it never uses", (t) => {
  const c = child(t);
  mkdirSync(join(c.dir, ".pi", "agent"), { recursive: true });
  writeFileSync(join(c.dir, ".pi", "agent", "settings.json"), "{ not json");
  // `hc` refuses this name, which every command that talks to hc reports as an error.
  const env = { ...c.env, HC_SESSION: "a/b" };
  const r = pelegate(t, ["hook", "stop"], { dir: c.dir, env, input: STOP_INPUT });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, "");
  assert.equal(c.queues.settled.list().length, 1);
  c.queues.injections.append({ text: "please look", mode: "prompt", at: 0 });
  writeFileSync(join(c.mailbox, "claude-tools-listed"), "");
  const woken = pelegate(t, REWAKE, { dir: c.dir, env });
  assert.equal(woken.status, 2, woken.stderr);
  assert.match(woken.stderr, /\nplease look\n$/);
});

test("help, version, usage errors and the static hook output load the entry's modules alone", (t) => {
  for (const [args, status] of [
    [["--version"], 0],
    [["--help"], 0],
    [["no-such-command"], 64],
    [["hook", "settings"], 0],
    [["hook", "mcp-config"], 0],
  ] as const) {
    const r = pelegate(t, [...args]);
    assert.equal(r.status, status, `${args.join(" ")}: ${r.stderr}`);
    assert.deepEqual(r.loaded, ENTRY, args.join(" "));
  }
});

test("a person's own `hook stop` and `hook prompt` load the owner's files alone, and say nothing", (t) => {
  // Every turn waits for these two: no settings, hc client, store or typebox.
  for (const action of ["stop", "prompt"]) {
    const r = pelegate(t, ["hook", action], { input: STOP_INPUT });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], action);
    assert.deepEqual(
      r.loaded,
      [
        ...ENTRY,
        "adapters/claude-owner-notifier.ts",
        "adapters/claude-queue.ts",
        "cli/owner-hook.ts",
        "store/fs-atomic.ts",
      ].sort(),
      action,
    );
  }
});

test("a hook whose module fails to load says so and exits 0, never the wake code or a hook failure", (t) => {
  const c = child(t);
  c.queues.injections.append({ text: "please look", mode: "prompt", at: 0 });
  for (const [args, prefix] of [
    [["hook", "stop"], "pelegate hook stop: "],
    [REWAKE, "pelegate hook: "],
  ] as const) {
    const r = pelegate(t, [...args], { ...c, fail: "cli/child-main.ts" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(
      r.stderr,
      new RegExp(
        `^${prefix}cannot load pelegate: broken module cli/child-main\\.ts Action: reinstall [^\\n]*\\n$`,
      ),
    );
  }
  assert.equal(c.queues.injections.list().length, 1, "the message waits for the next hook");
});
