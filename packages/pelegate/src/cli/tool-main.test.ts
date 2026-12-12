// The `tool` client against the real server over a real Unix socket (the pieces are unit-tested
// separately; this is the seam between them).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startToolServer } from "../adapters/tool-server.ts";
import { callToolSocket } from "../adapters/tool-transport.ts";
import { runToolClient } from "./tool-client.ts";

async function run(
  t: TestContext,
  command: { tool?: string; json: boolean },
  stdin: string,
  mutate: (env: Record<string, string>) => void = () => undefined,
) {
  const root = mkdtempSync(join(tmpdir(), "pgt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const server = await startToolServer({
    dataRoot: root,
    sessionId: "owner-session",
    tools: [
      { name: "echo", call: async (args) => ({ text: JSON.stringify(args), isError: false }) },
      { name: "fail", call: async () => ({ text: "it failed", isError: true }) },
    ],
  });
  const env = { ...server.env };
  mutate(env);
  const outs: string[] = [];
  const errs: string[] = [];
  const code = await runToolClient(command, {
    env,
    readStdin: async () => stdin,
    call: callToolSocket,
    out: (text) => outs.push(text),
    err: (text) => errs.push(text),
  });
  await server.close();
  return { code, outs, errs, env };
}

test("client and server: arguments with quotes and $HOME arrive intact; exit 0", async (t) => {
  const args = { task: 'it\'s a "test" of $HOME and `x`', n: 2 };
  const r = await run(t, { tool: "echo", json: true }, JSON.stringify(args));
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.outs[0]!), args);
});

test("client and server: a tool error is exit 1, a listing names the tools", async (t) => {
  const failed = await run(t, { tool: "fail", json: true }, "");
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.errs, ["it failed"]);
  const listed = await run(t, { json: false }, "");
  assert.deepEqual(listed.outs, ["echo\nfail"]);
});

test("client and server: a wrong token is exit 2 and an unknown tool is exit 64 naming the tools", async (t) => {
  const bad = await run(t, { tool: "echo", json: true }, "{}", (env) => {
    env.PELEGATE_TOOL_TOKEN = "0".repeat(64);
  });
  assert.equal(bad.code, 2);
  assert.match(bad.errs[0]!, /\(auth\).*token is missing or wrong.*Action: /s);
  const unknown = await run(t, { tool: "nope", json: true }, "{}");
  assert.equal(unknown.code, 64);
  assert.match(unknown.errs[0]!, /Available tools: echo, fail/);
});

test("client: a stopped owner is exit 2 saying the socket is gone", async (t) => {
  const r = await run(t, { tool: "echo", json: true }, "{}", () => undefined);
  assert.equal(r.code, 0);
  const root = mkdtempSync(join(tmpdir(), "pgt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const errs: string[] = [];
  const code = await runToolClient(
    { tool: "echo", json: true },
    {
      env: { PELEGATE_TOOL_SOCKET: join(root, "gone.sock"), PELEGATE_TOOL_TOKEN: "t" },
      readStdin: async () => "{}",
      call: callToolSocket,
      out: () => undefined,
      err: (text) => errs.push(text),
    },
  );
  assert.equal(code, 2);
  assert.match(errs[0]!, /does not exist.*owner is gone/s);
});
