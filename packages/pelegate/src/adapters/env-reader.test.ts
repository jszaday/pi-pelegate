import assert from "node:assert/strict";
import test from "node:test";
import {
  CHILD_ENV_NAMES,
  hasChildContract,
  parseChildIdentity,
  readProcessEnv,
  resolveDataRoot,
} from "./env-reader.ts";

const RUN = "11111111-1111-4111-8111-111111111111";

const contract = (patch: Record<string, string | undefined> = {}) => ({
  PELEGATE_CHILD: "1",
  PELEGATE_MAILBOX: "/agent/pelegate/mailboxes/abc",
  PELEGATE_RUN_ID: RUN,
  PELEGATE_OWNER_SESSION_ID: "owner-session",
  PELEGATE_SCOPE: "scope-session",
  PELEGATE_LABEL: "worker",
  PELEGATE_DEPTH: "2",
  PELEGATE_DEFINITION: "scout",
  PELEGATE_ALLOWED_DEFINITIONS: "scout, reviewer,,",
  ...patch,
});

const input = { sessionId: "s", cwd: "/work", agentDir: "/agent", dataRoot: "/agent/pelegate" };

test("env: a full contract parses into a child identity with the depth it was told", () => {
  const r = parseChildIdentity(contract(), { ...input, terminalId: "t1" });
  assert.ok(r.ok);
  assert.equal(r.value.role, "child");
  assert.equal(r.value.depth, 2);
  assert.equal(r.value.scopeId, "scope-session");
  assert.equal(r.value.terminalId, "t1");
  assert.deepEqual(r.value.child, {
    mailbox: "/agent/pelegate/mailboxes/abc",
    runId: RUN,
    ownerSessionId: "owner-session",
    label: "worker",
    definition: "scout",
    allowedDefinitions: ["scout", "reviewer"],
  });
});

test("env: an untrusted terminal id is left off the identity", () => {
  const r = parseChildIdentity(contract(), input);
  assert.ok(r.ok);
  assert.equal("terminalId" in r.value, false);
});

test("env: an empty allowed-definitions list is valid and means none", () => {
  const r = parseChildIdentity(contract({ PELEGATE_ALLOWED_DEFINITIONS: "" }), input);
  assert.ok(r.ok);
  assert.deepEqual(r.value.child.allowedDefinitions, []);
});

test("env: every missing variable is named in one error with an action", () => {
  const r = parseChildIdentity({ PELEGATE_CHILD: "1" }, input);
  assert.ok(!r.ok);
  for (const name of CHILD_ENV_NAMES.filter((n) => n !== "PELEGATE_CHILD"))
    assert.match(r.error.message, new RegExp(`${name} is not set`));
  assert.match(r.error.action, /delegate_agent or resume_agent/);
});

test("env: invalid values are rejected per variable (negative controls)", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ PELEGATE_MAILBOX: "relative/path" }, /PELEGATE_MAILBOX .* not an absolute path/],
    [{ PELEGATE_RUN_ID: "not-a-uuid" }, /PELEGATE_RUN_ID .* not a lowercase UUID/],
    [{ PELEGATE_LABEL: "Bad Label" }, /PELEGATE_LABEL .* does not match/],
    [{ PELEGATE_DEPTH: "-1" }, /PELEGATE_DEPTH .* not a non-negative integer/],
    [{ PELEGATE_DEPTH: "1.5" }, /PELEGATE_DEPTH .* not a non-negative integer/],
    [{ PELEGATE_DEPTH: "99999999999999999999" }, /PELEGATE_DEPTH .* too large/],
    [{ PELEGATE_CHILD: "yes" }, /PELEGATE_CHILD is "yes", not 1/],
    [{ PELEGATE_SCOPE: " " }, /PELEGATE_SCOPE is empty/],
  ];
  for (const [patch, expected] of cases) {
    const r = parseChildIdentity(contract(patch), input);
    assert.ok(!r.ok, JSON.stringify(patch));
    assert.match(r.error.message, expected);
  }
});

test("env: a partly inherited contract still counts as a child contract", () => {
  assert.equal(hasChildContract({}), false);
  assert.equal(hasChildContract({ PELEGATE_TEST: "1", HOME: "/h" }), false);
  assert.equal(hasChildContract({ PELEGATE_MAILBOX: "/x" }), true);
});

test("env: readProcessEnv returns a frozen copy", () => {
  const source: NodeJS.ProcessEnv = { A: "1" };
  const env = readProcessEnv(source);
  source.A = "2";
  assert.equal(env.A, "1");
  assert.throws(() => {
    (env as Record<string, string>).A = "3";
  }, TypeError);
});

const base = { home: "/home/u", cwd: "/work" };

test("data root: defaults to <agentDir>/pelegate so existing mailboxes do not move", () => {
  assert.equal(resolveDataRoot({}, "/home/u/.pi/agent", base), "/home/u/.pi/agent/pelegate");
  assert.equal(
    resolveDataRoot({ PELEGATE_DATA_DIR: "" }, "/home/u/.pi/agent", base),
    "/home/u/.pi/agent/pelegate",
  );
});

test("data root: PELEGATE_DATA_DIR overrides it; ~ expands and a relative path resolves against cwd", () => {
  const at = (dir: string) => resolveDataRoot({ PELEGATE_DATA_DIR: dir }, "/agent", base);
  assert.equal(at("/srv/pelegate"), "/srv/pelegate");
  assert.equal(at("~/state/pelegate"), "/home/u/state/pelegate");
  assert.equal(at("~"), "/home/u");
  assert.equal(at("state"), "/work/state");
});
