import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  FREEHAND_HOME_DIR,
  freehandEnv,
  prepareFreehandHome,
  withPreBashHook,
} from "./freehand-home.ts";

function dirs(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-fhhome-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailbox = join(root, "mailbox");
  const template = join(root, "template");
  mkdirSync(mailbox);
  mkdirSync(template);
  return { mailbox, template };
}

test("the home is private, inside the mailbox, and gets only config.json from the template", (t) => {
  const { mailbox, template } = dirs(t);
  writeFileSync(join(template, "config.json"), '{"model":"m"}');
  writeFileSync(join(template, "auth.json"), "secret");
  mkdirSync(join(template, "sessions"));
  const home = prepareFreehandHome(mailbox, template);
  assert.equal(home.dir, join(mailbox, FREEHAND_HOME_DIR));
  assert.equal(home.configCopied, true);
  assert.deepEqual(readdirSync(home.dir), ["config.json"]);
  assert.equal(statSync(home.dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(home.dir, "config.json")).mode & 0o777, 0o600);
});

test("without a template config the home is empty and says so", (t) => {
  const { mailbox, template } = dirs(t);
  assert.equal(prepareFreehandHome(mailbox, template).configCopied, false);
  assert.equal(prepareFreehandHome(mailbox, undefined).configCopied, false);
  assert.ok(existsSync(join(mailbox, FREEHAND_HOME_DIR)));
});

test("FreeHand's environment drops pelegate and hc variables and points at the isolated home", () => {
  const env = freehandEnv(
    {
      PATH: "/usr/bin",
      FREEHAND_HOME: "/owner/home",
      PELEGATE_RUN_ID: "x",
      PELEGATE_MAILBOX: "/m",
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: "/s",
      HC_SESSION: "s",
    },
    "/child/home",
  );
  assert.deepEqual(env, { PATH: "/usr/bin", FREEHAND_HOME: "/child/home" });
});

test("FreeHand's environment gets back only the call queue directory and the run id when given", () => {
  const input = { PATH: "/usr/bin", PELEGATE_MAILBOX: "/m", PELEGATE_RUN_ID: "x", HC_SESSION: "s" };
  assert.deepEqual(freehandEnv(input, "/h", { dir: "/m/freehand-calls", runId: "run-1" }), {
    PATH: "/usr/bin",
    FREEHAND_HOME: "/h",
    PELEGATE_CALLS_DIR: "/m/freehand-calls",
    PELEGATE_CALLS_RUN: "run-1",
  });
  assert.deepEqual(freehandEnv(input, "/h"), { PATH: "/usr/bin", FREEHAND_HOME: "/h" });
});

test("withPreBashHook keeps every owner hook form and every other key; ours runs first", () => {
  for (const [existing, kept] of [
    [undefined, []],
    ["/o/a.sh", ["/o/a.sh"]],
    [{ command: "/o/b.sh", timeout_s: 5 }, [{ command: "/o/b.sh", timeout_s: 5 }]],
    [
      ["/o/a.sh", { command: "/o/b.sh" }],
      ["/o/a.sh", { command: "/o/b.sh" }],
    ],
  ] as const) {
    const out = withPreBashHook(
      {
        model: "m",
        hooks: { post_turn: "/o/n.sh", ...(existing !== undefined ? { pre_bash: existing } : {}) },
      },
      "ours",
    ) as { model: string; hooks: { pre_bash: unknown[]; post_turn: string } };
    assert.equal(out.model, "m");
    assert.equal(out.hooks.post_turn, "/o/n.sh");
    assert.deepEqual(out.hooks.pre_bash, [{ command: "ours", timeout_s: 10 }, ...kept]);
  }
  assert.deepEqual(withPreBashHook({}, "ours"), {
    hooks: { pre_bash: [{ command: "ours", timeout_s: 10 }] },
  });
  assert.deepEqual(
    (withPreBashHook({ hooks: "garbage" }, "ours") as { hooks: { pre_bash: unknown[] } }).hooks
      .pre_bash,
    [{ command: "ours", timeout_s: 10 }],
  );
});

test("prepareFreehandHome with a hook merges into the template, or creates the config without one", (t) => {
  const { mailbox, template } = dirs(t);
  writeFileSync(join(template, "config.json"), '{"model":"m","hooks":{"pre_bash":["/o/a.sh"]}}');
  const home = prepareFreehandHome(mailbox, template, "ours");
  const config = JSON.parse(readFileSync(join(home.dir, "config.json"), "utf8"));
  assert.equal(config.model, "m");
  assert.deepEqual(config.hooks.pre_bash, [{ command: "ours", timeout_s: 10 }, "/o/a.sh"]);
  assert.equal(statSync(join(home.dir, "config.json")).mode & 0o777, 0o600);
  const bare = prepareFreehandHome(join(mailbox, "..", "other"), undefined, "ours");
  assert.equal(bare.configCopied, false);
  assert.deepEqual(JSON.parse(readFileSync(join(bare.dir, "config.json"), "utf8")), {
    hooks: { pre_bash: [{ command: "ours", timeout_s: 10 }] },
  });
});

test("a template that cannot take the hook is an error naming the file and the action, never a copy without the policy", (t) => {
  const { mailbox, template } = dirs(t);
  writeFileSync(join(template, "config.json"), "{ nope");
  assert.throws(
    () => prepareFreehandHome(mailbox, template, "ours"),
    /config\.json cannot be read as JSON.*freehandPolicy: off/s,
  );
  writeFileSync(join(template, "config.json"), "[1]");
  assert.throws(
    () => prepareFreehandHome(mailbox, template, "ours"),
    /is not a JSON object.*Action:/s,
  );
  assert.equal(existsSync(join(mailbox, FREEHAND_HOME_DIR, "config.json")), false);
});
