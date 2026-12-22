import assert from "node:assert/strict";
import test from "node:test";
import { LABEL_PATTERN } from "../kinds/patterns.ts";
import * as kindsRef from "../kinds/result-ref.ts";
import type { AnyRecord } from "../ports/records.ts";
import {
  chooseLabel,
  correlate,
  deriveLabel,
  findAsk,
  formatResultRef,
  hasResult,
  isValidLabel,
  LABEL_MAX_LENGTH,
  parseResultRef,
  requestIdOf,
} from "./correlation.ts";

const REQ = "22222222-2222-4222-8222-222222222222";
const env = (id: string, createdAt = 1) => ({
  version: 1 as const,
  id,
  runId: "11111111-1111-4111-8111-111111111111",
  ownerSessionId: "o",
  scopeId: "s",
  label: "scout",
  createdAt,
});

test("parseResultRef accepts herdsman's refs and rejects its invalid ones", () => {
  // Oracle: herdsman core.test.ts "validates semantic refs and result bindings".
  assert.deepEqual(parseResultRef("result:researcher_1#12"), { label: "researcher_1", index: 12 });
  for (const invalid of [
    "result:Researcher#1",
    "result:researcher#01",
    "result:researcher#0",
    "result:researcher#9007199254740992",
    "result:researcher",
    "result:#1",
    " result:a#1",
    "result:a#1 ",
  ])
    assert.equal(parseResultRef(invalid), undefined, invalid);
});

test("formatResultRef round-trips through parseResultRef and refuses bad input", () => {
  assert.equal(formatResultRef("scout", 3), "result:scout#3");
  assert.deepEqual(parseResultRef(formatResultRef("a-b_c", 40)), { label: "a-b_c", index: 40 });
  assert.throws(() => formatResultRef("Scout", 1), /must match .* pass a label/);
  assert.throws(() => formatResultRef("scout", 0), /positive integer/);
  assert.throws(() => formatResultRef("scout", 1.5), /positive integer/);
});

test("label length constant agrees with the shared label pattern", () => {
  const re = new RegExp(LABEL_PATTERN);
  assert.equal(re.test("a".repeat(LABEL_MAX_LENGTH)), true);
  assert.equal(re.test("a".repeat(LABEL_MAX_LENGTH + 1)), false);
  assert.equal(isValidLabel("a".repeat(LABEL_MAX_LENGTH + 1)), false);
  assert.equal(isValidLabel(7), false);
});

test("chooseLabel keeps a free base and suffixes a taken one", () => {
  // Oracle: herdsman chooseLabel.
  assert.equal(chooseLabel("reviewer", new Set()), "reviewer");
  assert.equal(chooseLabel("reviewer", new Set(["reviewer"])), "reviewer-2");
  assert.equal(chooseLabel("reviewer", new Set(["reviewer", "reviewer-2"])), "reviewer-3");
  // Negative control: a taken suffix is skipped, not reused.
  assert.notEqual(chooseLabel("reviewer", new Set(["reviewer", "reviewer-2"])), "reviewer-2");
});

test("deriveLabel always yields a valid label, even for awkward definition names", () => {
  for (const name of [
    "Code Reviewer",
    "9lives",
    "___",
    "",
    "über-agent",
    "x".repeat(80),
    "a.b/c",
  ]) {
    const label = deriveLabel(name, new Set());
    assert.equal(isValidLabel(label), true, `${JSON.stringify(name)} -> ${label}`);
  }
  assert.equal(deriveLabel("Code Reviewer", new Set()), "code-reviewer");
  assert.equal(deriveLabel("", new Set()), "agent");
});

test("a suffixed long label stays within the length limit and unique", () => {
  const long = "x".repeat(LABEL_MAX_LENGTH);
  const taken = new Set([long]);
  const next = deriveLabel(long, taken);
  assert.equal(next.length <= LABEL_MAX_LENGTH, true);
  assert.equal(taken.has(next), false);
  assert.equal(isValidLabel(next), true);
});

test("correlate groups records by request id and keeps the latest result", () => {
  const ASK = "33333333-3333-4333-8333-333333333333";
  const records: AnyRecord[] = [
    { ...env(REQ), kind: "request", text: "t" },
    { ...env(ASK), kind: "ask", requestId: REQ, piSessionId: "p", question: "q" },
    {
      ...env("44444444-4444-4444-8444-444444444444"),
      kind: "steer",
      requestId: REQ,
      text: "s",
    },
    {
      ...env("55555555-5555-4555-8555-555555555555", 10),
      kind: "result",
      requestId: REQ,
      piSessionId: "p",
      outcome: "completed",
      text: "late",
      completedAt: 10,
    },
    {
      ...env("66666666-6666-4666-8666-666666666666", 5),
      kind: "result",
      requestId: REQ,
      piSessionId: "p",
      outcome: "failed",
      completedAt: 5,
    },
  ];
  const thread = correlate(records).get(REQ);
  assert.ok(thread);
  assert.equal(thread.request?.id, REQ);
  assert.equal(thread.others.length, 2);
  assert.equal(thread.result?.createdAt, 10, "an older replayed result does not replace a newer");
  assert.equal(hasResult(thread), true);
  assert.equal(findAsk(thread, ASK)?.question, "q");
  assert.equal(findAsk(thread, REQ), undefined);
  assert.equal(hasResult(undefined), false);
});

test("requestIdOf: a request is its own id, peers have none", () => {
  assert.equal(requestIdOf({ ...env(REQ), kind: "request", text: "t" }), REQ);
  assert.equal(
    requestIdOf({
      ...env("77777777-7777-4777-8777-777777777777"),
      kind: "peerMessage",
      fromSessionId: "a",
      fromName: "a",
      fromCwd: "/",
      toSessionId: "b",
      text: "hi",
    }),
    undefined,
  );
});

test("core re-exports the one result-ref implementation from kinds", () => {
  assert.equal(parseResultRef, kindsRef.parseResultRef);
  assert.equal(formatResultRef, kindsRef.formatResultRef);
  assert.equal(isValidLabel, kindsRef.isValidLabel);
});

test("formatResultRef names the sequence number in its index error", () => {
  assert.throws(() => formatResultRef("scout", 0), /sequence number of the stored result record/);
});
