// What the commands that need the runtime load, and that both MCP servers answer from the real entry
// point (#149). The light paths, and why modules are what is checked, are in cli-modules.test.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { child, pelegate } from "./support/cli-process.ts";

test("a peer command loads the runtime but neither MCP server nor the tools they serve", (t) => {
  const r = pelegate(t, ["whoami"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.loaded.includes("cli/session-main.ts"));
  assert.deepEqual(
    r.loaded.filter((m) =>
      /^(cli\/(owner-main|child-|mcp)|runtime\/|tools\/|child-tools\/)/.test(m),
    ),
    [],
  );
});

test("`mcp` serves the owner's tools, or the child's under the child contract, without the other server", (t) => {
  const frames = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whoami", arguments: {} } },
  ];
  const input = frames.map((frame) => `${JSON.stringify(frame)}\n`).join("");
  const toolsOf = (stdout: string): string[] => {
    const replies = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result: { tools: { name: string }[] } });
    return replies.find((reply) => reply.id === 2)!.result.tools.map((tool) => tool.name);
  };
  const owner = pelegate(t, ["mcp"], { input });
  assert.equal(owner.status, 0, owner.stderr);
  assert.ok(toolsOf(owner.stdout).includes("delegate_agent"));
  assert.ok(owner.loaded.includes("cli/owner-main.ts"));
  assert.ok(!owner.loaded.includes("cli/child-mcp.ts"));
  const c = child(t);
  // Claude Code's id for the session wins over an inherited CLI id: the bootstrap reserved the former.
  const env = { ...c.env, CLAUDE_CODE_SESSION_ID: "claude-9" };
  const served = pelegate(t, ["mcp"], { dir: c.dir, env, input });
  assert.equal(served.status, 0, served.stderr);
  assert.ok(toolsOf(served.stdout).includes("await_owner"));
  assert.ok(!toolsOf(served.stdout).includes("delegate_agent"));
  assert.match(served.stdout, /session id: claude-9/);
  assert.ok(served.loaded.includes("cli/child-mcp.ts"));
  assert.ok(!served.loaded.includes("cli/owner-main.ts"));
});

test("a command whose module fails to load exits 1 with the cause on stderr", (t) => {
  const r = pelegate(t, ["whoami"], { fail: "cli/session-main.ts" });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /broken module cli\/session-main\.ts Action: reinstall/);
});
