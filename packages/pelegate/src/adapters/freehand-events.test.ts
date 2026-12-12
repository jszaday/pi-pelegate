import assert from "node:assert/strict";
import test from "node:test";
import {
  parseFreehandLine,
  settledFromOutcome,
  usageTotals,
  type FreehandRunOutcome,
} from "./freehand-events.ts";

const outcome = (patch: Partial<FreehandRunOutcome>): FreehandRunOutcome => ({
  code: 0,
  signal: null,
  stderrTail: "",
  malformedLines: 0,
  toolStarts: 0,
  ...patch,
});
const done = (summary: string) => ({
  type: "result" as const,
  status: "done",
  summary,
});

test("parseFreehandLine reads the documented events and ignores what it does not know", () => {
  assert.deepEqual(
    parseFreehandLine('{"type":"session","schema":1,"id":"s1","path":"/x","resumed":false}'),
    { type: "session", id: "s1", schema: 1, resumed: false },
  );
  assert.deepEqual(
    parseFreehandLine(
      '{"type":"result","status":"done","summary":"pong","model":"m","usage":{"model_calls":2}}',
    ),
    { type: "result", status: "done", summary: "pong", model: "m", usage: { model_calls: 2 } },
  );
  assert.deepEqual(parseFreehandLine('{"type":"tool_start","name":"bash","args":{}}'), {
    type: "tool_start",
    name: "bash",
  });
  assert.deepEqual(parseFreehandLine('{"type":"brand_new_event","x":1}'), {
    type: "other",
    name: "brand_new_event",
  });
});

test("parseFreehandLine rejects lines that are not events (negative control)", () => {
  for (const line of [
    "",
    "plain text",
    "[1]",
    '{"no":"type"}',
    '{"type":"session"}',
    '{"type":"result"}',
  ])
    assert.equal(parseFreehandLine(line), undefined, JSON.stringify(line));
});

test("a normal run settles with its summary as the final text", () => {
  assert.deepEqual(settledFromOutcome(outcome({ result: done("pong") })), {
    aborted: false,
    finalText: "pong",
  });
});

test("exit 130, or a SIGINT death, is an aborted settle without a result", () => {
  assert.deepEqual(settledFromOutcome(outcome({ code: 130 })), { aborted: true });
  assert.deepEqual(settledFromOutcome(outcome({ code: null, signal: "SIGINT" })), {
    aborted: true,
  });
});

test("a run that ended without a usable result is an error naming cause and action, never completed", () => {
  const cases: [string, FreehandRunOutcome, RegExp][] = [
    ["no result event at exit 0", outcome({}), /printed no result event/],
    [
      "exit 2",
      outcome({ code: 2, stderrTail: "no credentials" }),
      /could not start.*no credentials/s,
    ],
    ["killed", outcome({ code: null, signal: "SIGKILL" }), /signal SIGKILL/],
    [
      "limit status",
      outcome({
        code: 1,
        result: { type: "result", status: "stopped_max_turns", summary: "max_turns=5 reached" },
      }),
      /stopped_max_turns: max_turns=5 reached \(exit 1\)/,
    ],
    ["empty reply", outcome({ result: done("   ") }), /without a reply text/],
    [
      "done but non-zero exit",
      outcome({ code: 1, result: done("pong") }),
      /status done: pong \(exit 1\)/,
    ],
    [
      "spawn failure",
      outcome({ code: null, spawnError: "spawn freehand ENOENT" }),
      /ENOENT.*Action/s,
    ],
  ];
  for (const [name, o, pattern] of cases) {
    const info = settledFromOutcome(o);
    assert.equal(info.aborted, false, name);
    assert.equal(info.finalText, undefined, name);
    assert.match(info.error ?? "", pattern, name);
    assert.match(info.error ?? "", /Action:/, name);
  }
});

test("usageTotals maps FreeHand's counters and is undefined without usage", () => {
  assert.equal(usageTotals(undefined), undefined);
  assert.deepEqual(
    usageTotals({ input_tokens: 10, output_tokens: 3, cached_tokens: 4, cost_usd: 0 }),
    { input: 10, output: 3, cacheRead: 4, cacheWrite: 0, cost: 0 },
  );
});
