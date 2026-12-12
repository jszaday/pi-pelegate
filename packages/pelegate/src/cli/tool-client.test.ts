import assert from "node:assert/strict";
import test from "node:test";
import {
  TOOL_SOCKET_ENV,
  TOOL_TOKEN_ENV,
  ToolTransportError,
  type ToolRequest,
  type ToolResponse,
  type TransportFailure,
} from "../adapters/tool-protocol.ts";
import { runToolClient, type ToolClientDeps } from "./tool-client.ts";

const TOKEN = "t".repeat(64);
const ENV = { [TOOL_SOCKET_ENV]: "/run/x.sock", [TOOL_TOKEN_ENV]: TOKEN };

function harness(patch: Partial<ToolClientDeps> & { stdin?: string } = {}): ToolClientDeps & {
  outs: string[];
  errs: string[];
  sent: { path: string; request: ToolRequest }[];
} {
  const outs: string[] = [];
  const errs: string[] = [];
  const sent: { path: string; request: ToolRequest }[] = [];
  return {
    env: ENV,
    readStdin: async () => patch.stdin ?? "{}",
    call: async (path, request) => {
      sent.push({ path, request });
      return { ok: true, text: "done", isError: false };
    },
    out: (text) => outs.push(text),
    err: (text) => errs.push(text),
    ...patch,
    outs,
    errs,
    sent,
  };
}

test("success prints the text on stdout, exit 0, and sends the token, tool and args once", async () => {
  const h = harness({ stdin: '{"task":"it\'s \\"x\\" $HOME"}' });
  assert.equal(await runToolClient({ tool: "delegate_agent", json: true }, h), 0);
  assert.deepEqual(h.outs, ["done"]);
  assert.deepEqual(h.errs, []);
  assert.deepEqual(h.sent, [
    {
      path: "/run/x.sock",
      request: { token: TOKEN, tool: "delegate_agent", args: { task: 'it\'s "x" $HOME' } },
    },
  ]);
});

test("empty or blank stdin means {}", async () => {
  for (const stdin of ["", "  \n"]) {
    const h = harness({ stdin });
    assert.equal(await runToolClient({ tool: "list_agents", json: true }, h), 0);
    assert.deepEqual(h.sent[0]!.request.args, {});
  }
});

test("no name lists the tools and reads no stdin", async () => {
  const h = harness({
    readStdin: async () => assert.fail("stdin must not be read"),
    call: async () => ({ ok: true, text: "a\nb", isError: false }),
  });
  assert.equal(await runToolClient({ json: false }, h), 0);
  assert.deepEqual(h.outs, ["a\nb"]);
});

test("a tool error goes to stderr with exit 1", async () => {
  const h = harness({ call: async () => ({ ok: true, text: "no such agent", isError: true }) });
  assert.equal(await runToolClient({ tool: "stop_agent", json: true }, h), 1);
  assert.deepEqual(h.errs, ["no such agent"]);
  assert.deepEqual(h.outs, []);
});

test("an unset environment fails with exit 2 naming both variables, before stdin is read", async () => {
  for (const env of [{}, { [TOOL_SOCKET_ENV]: "/x" }, { [TOOL_TOKEN_ENV]: TOKEN }]) {
    const h = harness({ env, readStdin: async () => assert.fail("stdin read") });
    assert.equal(await runToolClient({ tool: "list_agents", json: true }, h), 2);
    assert.match(
      h.errs[0]!,
      /PELEGATE_TOOL_SOCKET and PELEGATE_TOOL_TOKEN are not both set.*Action: /,
    );
    assert.equal(h.sent.length, 0);
  }
});

test("bad stdin is exit 64 with cause and action, and nothing is sent", async () => {
  for (const [stdin, cause] of [
    ["{nope", /stdin is not valid JSON/],
    ['"text"', /must be one JSON object/],
    ["[1]", /must be one JSON object/],
    ["null", /must be one JSON object/],
  ] as const) {
    const h = harness({ stdin });
    assert.equal(await runToolClient({ tool: "x", json: true }, h), 64, stdin);
    assert.match(h.errs[0]!, cause);
    assert.match(h.errs[0]!, /Action: /);
    assert.equal(h.sent.length, 0);
  }
});

test("each transport failure says what happened and what to do, exit 2", async () => {
  const cases: [TransportFailure, RegExp][] = [
    ["not_found", /does not exist.*owner is gone/s],
    ["refused", /nothing accepts connections.*owner is gone/s],
    ["denied", /permission denied.*another user/s],
    ["closed", /closed the connection before it answered.*may or may not have run/s],
    ["protocol", /not understood.*same version/s],
    ["other", /could not talk to the owner.*Action: /s],
  ];
  for (const [failure, text] of cases) {
    const h = harness({
      call: async () => {
        throw new ToolTransportError(failure, "detail");
      },
    });
    assert.equal(await runToolClient({ tool: "x", json: true }, h), 2, failure);
    assert.match(h.errs[0]!, text, failure);
    assert.match(h.errs[0]!, /Action: /, failure);
    assert.equal(h.sent.length, 0);
  }
});

test("a transport failure is never retried", async () => {
  let calls = 0;
  const h = harness({
    call: async () => {
      calls += 1;
      throw new ToolTransportError("closed", "x");
    },
  });
  await runToolClient({ tool: "delegate_agent", json: true }, h);
  assert.equal(calls, 1);
});

test("server refusals map to their exit codes and carry the server's cause and action", async () => {
  const cases: [ToolResponse & { ok: false }, number][] = [
    [{ ok: false, code: "auth", message: "the token is missing or wrong. Action: reopen" }, 2],
    [{ ok: false, code: "timeout", message: "no request. Action: resend" }, 2],
    [
      {
        ok: false,
        code: "unknown_tool",
        message: 'unknown tool "x". Available tools: a, b. Action: pick one',
      },
      64,
    ],
    [{ ok: false, code: "bad_request", message: "bad. Action: fix" }, 64],
    [{ ok: false, code: "too_large", message: "big. Action: less" }, 64],
  ];
  for (const [response, exit] of cases) {
    const h = harness({ call: async () => response });
    assert.equal(await runToolClient({ tool: "x", json: true }, h), exit, response.code);
    assert.ok(h.errs[0]!.includes(response.message), response.code);
  }
});

test("the token is never printed", async () => {
  for (const response of [
    { ok: false, code: "auth", message: "wrong" } as const,
    { ok: true, text: "x", isError: true } as const,
  ]) {
    const h = harness({ call: async () => response });
    await runToolClient({ tool: "x", json: true }, h);
    assert.ok(![...h.outs, ...h.errs].join("\n").includes(TOKEN));
  }
  const gone = harness({
    call: async () => {
      throw new ToolTransportError("other", "boom");
    },
  });
  await runToolClient({ tool: "x", json: true }, gone);
  assert.ok(!gone.errs.join("\n").includes(TOKEN));
});
