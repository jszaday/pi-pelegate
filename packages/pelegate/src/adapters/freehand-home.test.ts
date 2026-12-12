import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FREEHAND_HOME_DIR, freehandEnv, prepareFreehandHome } from "./freehand-home.ts";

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
