import assert from "node:assert/strict";
import test from "node:test";
import { Type, type TSchema } from "typebox";
import type {
  ExtensionToolContext,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { DEFAULTS, type Settings } from "@jszaday/pelegate/settings/schema";
import type { GateInput, ToolContext, ToolDef } from "@jszaday/pelegate/ports/tool";
import { registerAll, type PiToolHost } from "./pi-tools.ts";

/** Mirrors pi: registering a direct tool (re)activates it; setActiveTools replaces the set. */
class FakePi implements PiToolHost {
  tools = new Map<string, ToolDefinition>();
  registrations: string[] = [];
  active: string[] = ["read", "bash"];
  setCalls: string[][] = [];
  /** Tools other sources registered, by name: `source` and `path` as pi reports them. */
  others = new Map<string, { source: string; path: string }>([
    ["read", { source: "builtin", path: "<builtin:read>" }],
    ["bash", { source: "builtin", path: "<builtin:bash>" }],
  ]);
  getAllTools(): ToolInfo[] {
    const infos = [...this.others].map(([name, src]) => ({ name, ...src }));
    // pi lists one tool per name: an earlier-loaded source's registration wins over ours.
    for (const name of this.tools.keys())
      if (!this.others.has(name)) infos.push({ name, source: "local", path: "/x/pelegate" });
    return infos.map(
      ({ name, source, path }) =>
        ({
          name,
          description: name,
          parameters: Type.Object({}),
          exposure: "direct",
          sourceInfo: { path, source, scope: "user", origin: "top-level" },
        }) as unknown as ToolInfo,
    );
  }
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

test("tools.namePrefix renames every registered tool and its gate", () => {
  const pi = new FakePi();
  const reg = registerAll(
    pi,
    [tool("list_agents"), tool("await_owner", { enabled: (g) => g.scope.isChild })],
    () => ctxFor("x"),
    () => gate(),
    { namePrefix: "pg_" },
  );
  assert.deepEqual(reg.names, ["pg_list_agents", "pg_await_owner"]);
  assert.deepEqual([...pi.tools.keys()], ["pg_list_agents", "pg_await_owner"]);
  assert.equal(pi.tools.get("pg_list_agents")!.name, "pg_list_agents");
  assert.deepEqual(
    pi.active,
    ["read", "bash", "pg_list_agents"],
    "the gate hides the prefixed name",
  );
});

test("a name another source registered is skipped and reported with both sources", () => {
  const pi = new FakePi();
  pi.others.set("list_agents", { source: "npm:other-ext", path: "/ext/other/index.ts" });
  const reg = registerAll(
    pi,
    [tool("list_agents"), tool("stop_agent")],
    () => ctxFor("x"),
    () => gate(),
    { ownSource: "/opt/pelegate/src/index.ts" },
  );
  assert.deepEqual(reg.names, ["stop_agent"]);
  assert.ok(!pi.registrations.includes("list_agents"), "ours is not registered over theirs");
  assert.equal(reg.collisions.length, 1);
  const [c] = reg.collisions;
  assert.equal(c!.name, "list_agents");
  assert.match(c!.message, /npm:other-ext \(\/ext\/other\/index\.ts\)/);
  assert.match(c!.message, /\/opt\/pelegate\/src\/index\.ts/);
  assert.match(c!.message, /tools\.namePrefix/);
});

test("a prefix avoids the collision; re-registering on the same host is not a collision", () => {
  const pi = new FakePi();
  pi.others.set("list_agents", { source: "npm:other-ext", path: "/ext/other/index.ts" });
  const first = registerAll(
    pi,
    [tool("list_agents")],
    () => ctxFor("x"),
    () => gate(),
    {
      namePrefix: "pg_",
    },
  );
  assert.deepEqual(first.collisions, []);
  const again = registerAll(
    pi,
    [tool("list_agents")],
    () => ctxFor("x"),
    () => gate(),
    {
      namePrefix: "pg_",
    },
  );
  assert.deepEqual(again.collisions, [], "pelegate's own earlier registration is not foreign");
  assert.deepEqual(again.names, ["pg_list_agents"]);
});

test("recheck reports a tool another source took over after pelegate registered, once", () => {
  const pi = new FakePi();
  const reg = registerAll(
    pi,
    [tool("list_agents"), tool("stop_agent")],
    () => ctxFor("x"),
    () => gate(),
    { ownSource: "/opt/pelegate/src/index.ts" },
  );
  assert.deepEqual(reg.recheck(), [], "nothing changed since registration");
  pi.others.set("list_agents", { source: "npm:late-ext", path: "/ext/late/index.ts" });
  const [shadowed, ...rest] = reg.recheck();
  assert.deepEqual(rest, []);
  assert.equal(shadowed!.name, "list_agents");
  assert.equal(shadowed!.source, "npm:late-ext (/ext/late/index.ts)");
  assert.match(
    shadowed!.message,
    /"list_agents" now resolves to npm:late-ext \(\/ext\/late\/index\.ts\)/,
  );
  assert.match(shadowed!.message, /\/opt\/pelegate\/src\/index\.ts/);
  assert.match(shadowed!.message, /tools\.namePrefix/);
  assert.match(shadowed!.message, /\/reload/);
  assert.deepEqual(reg.recheck(), [], "the same takeover is reported once");
  pi.others.set("list_agents", { source: "npm:third-ext", path: "/ext/third/index.ts" });
  assert.equal(reg.recheck().length, 1, "a different holder is a new report");
});

test("recheck stays quiet when nothing is taken over or pi cannot list tools", () => {
  const pi = new FakePi();
  pi.others.set("web_search", { source: "npm:search", path: "/ext/search/index.ts" });
  const reg = registerAll(
    pi,
    [tool("list_agents")],
    () => ctxFor("x"),
    () => gate(),
  );
  pi.others.set("grep", { source: "npm:other", path: "/ext/other/index.ts" });
  assert.deepEqual(reg.recheck(), [], "an unrelated tool arriving is not a collision");
  const bare = new FakePi();
  Object.defineProperty(bare, "getAllTools", { value: undefined });
  const noList = registerAll(
    bare,
    [tool("list_agents")],
    () => ctxFor("x"),
    () => gate(),
  );
  assert.deepEqual(noList.recheck(), []);
});
