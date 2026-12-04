import assert from "node:assert/strict";
import test from "node:test";
import { Type, type TSchema } from "typebox";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEFAULTS, type Settings } from "../settings/schema.ts";
import type { GateInput, ToolContext, ToolDef } from "../ports/tool.ts";
import { registerAll, type PiToolHost } from "./pi-tools.ts";

/** Mirrors pi: registering a direct tool (re)activates it; setActiveTools replaces the set. */
class FakePi implements PiToolHost {
  tools = new Map<string, ToolDefinition>();
  registrations: string[] = [];
  active: string[] = ["read", "bash"];
  setCalls: string[][] = [];
  registerTool(tool: ToolDefinition<any, any, any>): void {
    this.tools.set(tool.name, tool);
    this.registrations.push(tool.name);
    if (!this.active.includes(tool.name)) this.active.push(tool.name);
  }
  getActiveTools(): string[] {
    return [...this.active];
  }
  setActiveTools(names: string[]): void {
    this.setCalls.push([...names]);
    this.active = [...names];
  }
}

const withSettings = (patch: (s: Settings) => void): Settings => {
  const s = structuredClone(DEFAULTS);
  patch(s);
  return s;
};

const gate = (settings: Settings = DEFAULTS, isChild = false): GateInput => ({
  settings,
  scope: { depth: isChild ? 1 : 0, isChild, insideHc: true },
});

const tool = (name: string, extra: Partial<ToolDef> = {}): ToolDef => ({
  name,
  label: name,
  description: `${name} tool`,
  parameters: Type.Object({}),
  execute: async () => ({ text: `${name} ran` }),
  ...extra,
});

const ctxFor = (toolCallId: string) => ({ toolCallId }) as unknown as ToolContext;

test("registers every def with its metadata and the evaluated schema", () => {
  const pi = new FakePi();
  const reg = registerAll(
    pi,
    [
      tool("list_agents", {
        promptSnippet: "Coordinate agents",
        promptGuidelines: ["Do not poll"],
      }),
      tool("delegate_agent", {
        parameters: ({ settings }) =>
          settings.delegation.allowAgentCwdOverride
            ? Type.Object({ task: Type.String(), cwd: Type.String() })
            : Type.Object({ task: Type.String() }),
      }),
    ],
    () => ctxFor("x"),
    () => gate(),
  );
  assert.deepEqual(reg.names, ["list_agents", "delegate_agent"]);
  const list = pi.tools.get("list_agents")!;
  assert.equal(list.promptSnippet, "Coordinate agents");
  assert.deepEqual(list.promptGuidelines, ["Do not poll"]);
  assert.equal(list.exposure, "direct");
  assert.equal(list.executionMode, "sequential");
  const params = pi.tools.get("delegate_agent")!.parameters as TSchema & {
    properties: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(params.properties), ["task"]);
});

test("gates hide tools via setActiveTools and refresh shows them again", () => {
  const pi = new FakePi();
  let current = gate();
  const reg = registerAll(
    pi,
    [tool("list_agents"), tool("await_owner", { enabled: (g) => g.scope.isChild })],
    () => ctxFor("x"),
    () => current,
  );
  assert.deepEqual(pi.active, ["read", "bash", "list_agents"]);

  current = gate(DEFAULTS, true);
  reg.refresh();
  assert.deepEqual(pi.active, ["read", "bash", "list_agents", "await_owner"]);

  const calls = pi.setCalls.length;
  reg.refresh();
  assert.equal(pi.setCalls.length, calls, "no setActiveTools call when nothing changed");
});

test("a tool the user deactivated is not re-activated by a gate", () => {
  const pi = new FakePi();
  let current = gate();
  const reg = registerAll(
    pi,
    [tool("message_peer", { enabled: (g) => g.settings.peers.enabled })],
    () => ctxFor("x"),
    () => current,
  );
  pi.active = pi.active.filter((n) => n !== "message_peer"); // user turned it off
  current = gate(withSettings((s) => (s.peers.enabled = !s.peers.enabled)));
  reg.refresh();
  current = gate();
  reg.refresh();
  assert.ok(!pi.active.includes("message_peer"));
});

test("refresh re-registers only changed schemas and keeps the active set", () => {
  const pi = new FakePi();
  let current = gate();
  const reg = registerAll(
    pi,
    [
      tool("list_agents"),
      tool("delegate_agent", {
        parameters: ({ settings }) =>
          settings.delegation.allowAgentCwdOverride
            ? Type.Object({ cwd: Type.String() })
            : Type.Object({}),
      }),
    ],
    () => ctxFor("x"),
    () => current,
  );
  pi.active = ["read", "list_agents"]; // the user deactivated delegate_agent
  pi.registrations = [];

  reg.refresh();
  assert.deepEqual(pi.registrations, [], "unchanged schema is not re-registered");

  current = gate(withSettings((s) => (s.delegation.allowAgentCwdOverride = true)));
  reg.refresh();
  assert.deepEqual(pi.registrations, ["delegate_agent"]);
  assert.deepEqual(pi.active, ["read", "list_agents"], "re-registration did not re-activate");
  const params = pi.tools.get("delegate_agent")!.parameters as { properties: object };
  assert.deepEqual(Object.keys(params.properties), ["cwd"]);
});

test("execute builds the context per call and maps the result", async () => {
  const pi = new FakePi();
  const seen: Array<{ params: unknown; ctx: ToolContext; signal: AbortSignal | undefined }> = [];
  registerAll(
    pi,
    [
      tool("ok_tool", {
        execute: async (params, ctx, signal) => {
          seen.push({ params, ctx, signal });
          return { text: "done", details: { n: 1 } };
        },
      }),
      tool("err_tool", { execute: async () => ({ text: "no such agent", isError: true }) }),
    ],
    (info) => ctxFor(info.toolCallId),
    () => gate(),
  );
  const piCtx = {} as ExtensionToolContext;
  const signal = new AbortController().signal;
  const ok = await pi.tools.get("ok_tool")!.execute("call-1", { a: 1 }, signal, undefined, piCtx);
  assert.deepEqual(ok, { content: [{ type: "text", text: "done" }], details: { n: 1 } });
  assert.equal(seen[0]!.ctx.toolCallId, "call-1");
  assert.deepEqual(seen[0]!.params, { a: 1 });
  assert.equal(seen[0]!.signal, signal);

  const err = await pi.tools.get("err_tool")!.execute("call-2", {}, undefined, undefined, piCtx);
  assert.deepEqual(err, {
    content: [{ type: "text", text: "no such agent" }],
    details: {},
    isError: true,
  });
});

test("a makeCtx failure reaches pi as a thrown error", async () => {
  const pi = new FakePi();
  registerAll(
    pi,
    [tool("list_agents")],
    () => {
      throw new Error("pelegate is not started in this session; run /reload");
    },
    () => gate(),
  );
  await assert.rejects(
    pi.tools.get("list_agents")!.execute("c", {}, undefined, undefined, {} as ExtensionToolContext),
    /not started/,
  );
});

test("duplicate tool names are refused before anything registers", () => {
  const pi = new FakePi();
  assert.throws(
    () =>
      registerAll(
        pi,
        [tool("a"), tool("a")],
        () => ctxFor("x"),
        () => gate(),
      ),
    /"a" appears twice/,
  );
  assert.equal(pi.registrations.length, 0);
});
