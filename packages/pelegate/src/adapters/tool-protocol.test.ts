import assert from "node:assert/strict";
import test from "node:test";
import { parseRequest, parseResponse } from "./tool-protocol.ts";

test("parseRequest accepts a call, a list and defaults args to {}", () => {
  assert.deepEqual(parseRequest('{"token":"t","tool":"a","args":{"x":1}}'), {
    ok: true,
    request: { token: "t", tool: "a", args: { x: 1 } },
  });
  assert.deepEqual(parseRequest('{"token":"t","tool":"a"}'), {
    ok: true,
    request: { token: "t", tool: "a", args: {} },
  });
  assert.deepEqual(parseRequest('{"token":"t","list":true}'), {
    ok: true,
    request: { token: "t", list: true },
  });
});

test("parseRequest refuses what is not a request and keeps the offered token", () => {
  for (const [line, reason] of [
    ["nope", /not valid JSON/],
    ["[1]", /not a JSON object/],
    ['{"token":"t"}', /needs a `tool` name/],
    ['{"token":"t","tool":""}', /needs a `tool` name/],
    ['{"token":"t","tool":"a","args":[1]}', /`args` must be a JSON object/],
    ['{"token":"t","tool":"a","args":"s"}', /`args` must be a JSON object/],
  ] as const) {
    const parsed = parseRequest(line);
    assert.equal(parsed.ok, false, line);
    if (!parsed.ok) assert.match(parsed.reason, reason);
  }
  const bad = parseRequest('{"token":"t","tool":"a","args":5}');
  assert.ok(!bad.ok && bad.token === "t");
  const noToken = parseRequest('{"tool":1}');
  assert.ok(!noToken.ok && noToken.token === "");
});

test("parseResponse accepts the two shapes and nothing else", () => {
  assert.deepEqual(parseResponse('{"ok":true,"text":"hi","isError":false}'), {
    ok: true,
    text: "hi",
    isError: false,
  });
  assert.deepEqual(parseResponse('{"ok":false,"code":"auth","message":"m"}'), {
    ok: false,
    code: "auth",
    message: "m",
  });
  for (const line of [
    "x",
    "[]",
    '{"ok":true,"text":"hi"}',
    '{"ok":false,"code":"nope","message":"m"}',
    '{"ok":false,"code":"auth"}',
  ])
    assert.equal(parseResponse(line), undefined, line);
});
