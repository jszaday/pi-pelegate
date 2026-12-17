import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import type { AnyRecord, KindName } from "../ports/records.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { parseRecordFileName, recordFileName } from "./naming.ts";
import { KINDS } from "./registry.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const REQ = "22222222-2222-4222-8222-222222222222";
const ASK = "33333333-3333-4333-8333-333333333333";
const SHA = "a".repeat(64);

const envelope = (id: string) => ({
  version: 1 as const,
  id,
  runId: RUN,
  ownerSessionId: "owner-session",
  scopeId: "scope-session",
  label: "review-auth",
  createdAt: 1700000000000,
});

/** One valid record per core kind, with every optional field exercised somewhere. */
const VALID: Record<Exclude<KindName, "peerMessage">, AnyRecord> = {
  approvalRequest: {
    ...envelope("99999999-9999-4999-8999-999999999999"),
    kind: "approvalRequest",
    requestId: REQ,
    toolName: "bash",
    args: { command: "echo hi" },
    expiresAt: 1700000600000,
  },
  approvalAnswer: {
    ...envelope("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
    kind: "approvalAnswer",
    requestId: REQ,
    decision: "approve",
    approvalId: "99999999-9999-4999-8999-999999999999",
    reason: "looks fine",
    scope: "run",
    decidedBy: "owner-session",
  },
  request: {
    ...envelope(REQ),
    kind: "request",
    text: "review the auth module",
    attachments: [
      { type: "file", evidenceId: "ev-1", name: "notes.md", sha256: SHA, bytes: 12 },
      { type: "inline", name: "plan.txt", sha256: SHA, content: "step 1" },
      { type: "result", binding: { ref: "result:scout#3", canonicalRef: "scope/scout#3" } },
    ],
  },
  steer: {
    ...envelope("44444444-4444-4444-8444-444444444444"),
    terminalId: "t7",
    kind: "steer",
    requestId: REQ,
    text: "focus on token expiry",
  },
  interrupt: {
    ...envelope("55555555-5555-4555-8555-555555555555"),
    kind: "interrupt",
    requestId: REQ,
    text: "stop and summarise",
  },
  reply: {
    ...envelope("66666666-6666-4666-8666-666666666666"),
    kind: "reply",
    requestId: REQ,
    askId: ASK,
    text: "yes, proceed",
  },
  ask: {
    ...envelope(ASK),
    kind: "ask",
    requestId: REQ,
    piSessionId: "child-session",
    question: "may I delete the cache?",
  },
  ownerMessage: {
    ...envelope("77777777-7777-4777-8777-777777777777"),
    kind: "ownerMessage",
    requestId: REQ,
    piSessionId: "child-session",
    text: "found a second bug",
  },
  result: {
    ...envelope("88888888-8888-4888-8888-888888888888"),
    kind: "result",
    requestId: REQ,
    piSessionId: "child-session",
    outcome: "failed",
    error: { code: "aborted", message: "interrupted by owner" },
    contextUsage: { tokens: null, contextWindow: 200000, percent: null },
    completedAt: 1700000000500,
  },
};

const kindDef = (name: KindName) => {
  const def = KINDS.find((k) => k.name === name);
  assert.ok(def, `kind ${name} is registered`);
  return def;
};

for (const [name, sample] of Object.entries(VALID)) {
  test(`kind ${name}: accepts a valid record`, () => {
    const errors = [...Value.Errors(kindDef(name as KindName).schema, sample)];
    assert.deepEqual(errors, []);
  });

  test(`kind ${name}: rejects malformed records`, () => {
    const schema = kindDef(name as KindName).schema;
    const bad: Array<[string, unknown]> = [
      ["missing id", { ...sample, id: undefined }],
      ["non-uuid id", { ...sample, id: "not-a-uuid" }],
      ["uppercase uuid", { ...sample, id: "ABCDEF00-0000-4000-8000-000000000001" }],
      ["wrong version", { ...sample, version: 2 }],
      ["bad label", { ...sample, label: "Review Auth" }],
      ["extra property", { ...sample, paneId: "p1" }],
      ["herdsman workspaceId", { ...sample, workspaceId: "w1" }],
      ["wrong kind tag", { ...sample, kind: name === "steer" ? "reply" : "steer" }],
      ["negative createdAt", { ...sample, createdAt: -1 }],
    ];
    for (const [why, value] of bad) assert.equal(Value.Check(schema, value), false, why);
  });
}

test("kind-specific negative controls", () => {
  const check = (name: KindName, value: unknown) => Value.Check(kindDef(name).schema, value);
  assert.equal(check("request", { ...VALID.request, text: "" }), false, "empty request text");
  assert.equal(
    check("request", {
      ...VALID.request,
      attachments: [{ type: "file", evidenceId: "e", name: "n", sha256: "xyz", bytes: 1 }],
    }),
    false,
    "bad sha256",
  );
  assert.equal(
    check("request", { ...VALID.request, attachments: [{ type: "url", href: "x" }] }),
    false,
    "unknown attachment type",
  );
  const { askId: _askId, ...replyWithoutAsk } = VALID.reply as { askId: string };
  assert.equal(check("reply", replyWithoutAsk), false, "reply without askId");
  assert.equal(check("ask", { ...VALID.ask, question: "" }), false, "empty question");
  assert.equal(check("result", { ...VALID.result, outcome: "done" }), false, "unknown outcome");
  assert.equal(
    check("result", { ...VALID.result, error: { code: "boom", message: "x" } }),
    false,
    "unknown error code",
  );
  for (const outcome of ["completed", "failed", "interrupted", "exited"]) {
    assert.equal(check("result", { ...VALID.result, outcome }), true, `outcome ${outcome}`);
  }
  const { outcome: _o, ...resultWithoutOutcome } = VALID.result as { outcome: string };
  assert.equal(check("result", resultWithoutOutcome), false, "result without outcome");
  assert.equal(check("result", { ...VALID.result, status: "completed" }), false, "legacy status");
  assert.equal(
    check("result", { ...VALID.result, runningTasks: [{ id: "bg3", command: "npm test" }] }),
    true,
    "running tasks",
  );
  assert.equal(
    check("result", {
      ...VALID.result,
      runningTasks: [{ id: "bg3", command: "x", state: "background" }],
    }),
    false,
    "a running-task note takes no other fields",
  );
  const { completedAt: _c, ...resultWithoutCompletedAt } = VALID.result as {
    completedAt: number;
  };
  assert.equal(check("result", resultWithoutCompletedAt), false, "result without completedAt");
});

test("approval kinds: negative controls", () => {
  const check = (name: KindName, value: unknown) => Value.Check(kindDef(name).schema, value);
  const request = VALID.approvalRequest as unknown as Record<string, unknown>;
  const answer = VALID.approvalAnswer as unknown as Record<string, unknown>;
  assert.equal(check("approvalRequest", { ...request, toolName: "" }), false, "empty tool name");
  assert.equal(
    check("approvalRequest", { ...request, args: "ls" }),
    false,
    "args must be an object",
  );
  const { expiresAt: _e, ...withoutExpiry } = request;
  assert.equal(check("approvalRequest", withoutExpiry), false, "request without a deadline");
  assert.equal(
    check("approvalAnswer", { ...answer, decision: "maybe" }),
    false,
    "unknown decision",
  );
  assert.equal(check("approvalAnswer", { ...answer, scope: "forever" }), false, "unknown scope");
  assert.equal(check("approvalAnswer", { ...answer, approvalId: "not-a-uuid" }), false, "bad id");
  const { decidedBy: _d, ...anonymous } = answer;
  assert.equal(check("approvalAnswer", anonymous), false, "an answer names who decided");
  const { approvalId: _a, scope: _s, reason: _r, ...revoke } = answer;
  assert.equal(
    check("approvalAnswer", { ...revoke, decision: "revoke", toolName: "bash" }),
    true,
    "revoke names a tool",
  );
});

test("registry: names and prefixes are unique and include the peer kind", () => {
  const names = KINDS.map((k) => k.name);
  assert.deepEqual([...names].sort(), [...Object.keys(VALID), "peerMessage"].sort());
  assert.equal(new Set(KINDS.map((k) => k.storage.prefix)).size, KINDS.length);
});

test("registry: every size key names a numeric setting", () => {
  const settings = DEFAULTS as unknown as Record<string, Record<string, unknown>>;
  for (const k of KINDS) {
    for (const key of [k.storage.sizeLimitKey, k.storage.bodyLimitKey]) {
      if (key === undefined) continue;
      const [section, field] = key.split(".");
      assert.equal(typeof settings[section!]?.[field!], "number", `${k.name}: ${key}`);
    }
  }
});

test("registry: one directory per direction, matching the recipient", () => {
  const dirByRecipient = new Map<string, Set<string>>();
  for (const k of KINDS) {
    const dirs = dirByRecipient.get(k.delivery.recipient) ?? new Set();
    dirs.add(k.storage.directory);
    dirByRecipient.set(k.delivery.recipient, dirs);
    assert.equal(k.delivery.dedupeById, true, k.name);
    assert.equal(
      k.delivery.injection === "notify",
      k.delivery.recipient !== "child",
      `${k.name}: child-bound kinds inject, owner- and peer-bound kinds notify`,
    );
  }
  assert.deepEqual([...dirByRecipient.get("child")!], ["to-child"]);
  assert.deepEqual([...dirByRecipient.get("owner")!], ["to-owner"]);
  assert.deepEqual([...dirByRecipient.get("peer")!], ["inbox"]);
});

test("registry: result and ask wake an idle owner; every kind states its wake flag", () => {
  for (const k of KINDS) assert.equal(typeof k.delivery.wake, "boolean", k.name);
  for (const name of ["result", "ask"]) {
    assert.equal(KINDS.find((k) => k.name === name)?.delivery.wake, true, name);
  }
});

test("naming: round trip and lexical order equals sequence order", () => {
  const a = recordFileName("owner-message", 9, REQ);
  const b = recordFileName("request", 10, ASK);
  assert.deepEqual(parseRecordFileName(a), { seq: 9, prefix: "owner-message", id: REQ });
  assert.deepEqual(parseRecordFileName(b), { seq: 10, prefix: "request", id: ASK });
  assert.ok(a < b, "padded sequence sorts numerically");
});

test("naming: rejects bad input and foreign files", () => {
  assert.throws(() => recordFileName("request", 0, REQ), /out of range/);
  assert.throws(() => recordFileName("request", 1.5, REQ), /out of range/);
  assert.throws(() => recordFileName("request", Number.MAX_SAFE_INTEGER, REQ), /out of range/);
  assert.throws(() => recordFileName("Request", 1, REQ), /malformed/);
  assert.throws(() => recordFileName("request", 1, "not-a-uuid"), /malformed/);
  for (const name of [
    "state.json",
    `.000000000001-request-${REQ}.json.tmp`,
    `000000000000-request-${REQ}.json`,
    `1-request-${REQ}.json`,
    "000000000001-request-ABCDEF00-0000-4000-8000-000000000001.json",
  ])
    assert.equal(parseRecordFileName(name), undefined, name);
});
