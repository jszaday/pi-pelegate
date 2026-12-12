// The pi side of the tool tests: `registerOne(def)` registers a def through the real
// adapters/pi-tools.ts `registerAll` and returns a handle whose `run(params)` calls the registered
// pi tool's execute. The stubs it builds on are pelegate's (`@jszaday/pelegate/testing/stub-services`).

import assert from "node:assert/strict";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { ToolContext, ToolDef, GateInput } from "@jszaday/pelegate/ports/tool";
import {
  gateInput,
  makeToolContext,
  type StubServices,
} from "@jszaday/pelegate/testing/stub-services";
import {
  registerAll,
  type PiToolHost,
  type ToolRegistration,
} from "../../src/adapters/pi-tools.ts";

// ---------------------------------------------------------------------------------------------
// Fake pi tool host (mirrors adapters/pi-tools.test.ts)

/** Mirrors pi: registering a direct tool (re)activates it; setActiveTools replaces the set. */
export class FakePi implements PiToolHost {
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

export interface ToolRun {
  text: string;
  isError: boolean;
  details: Record<string, unknown>;
}

export interface RegisteredTool {
  pi: FakePi;
  registration: ToolRegistration;
  /** The tool as pi sees it. */
  tool: ToolDefinition<any, any, any>;
  /** Its parameter schema as registered. */
  schema: TSchema;
  /** Property names of the registered schema. */
  properties(): string[];
  /** Call the registered tool's execute, as pi would. */
  run(params: unknown, signal?: AbortSignal): Promise<ToolRun>;
}

/**
 * Register one def through the real `registerAll`. Gate and context default to DEFAULTS and a
 * fresh stub harness; pass `harness` to keep the stubs and `gate` to change settings or scope.
 */
export function registerOne<C extends ToolContext>(
  def: ToolDef<any, C>,
  options: { gate?: GateInput; ctx?: C } = {},
): RegisteredTool & { stubs?: StubServices } {
  const pi = new FakePi();
  const gate = options.gate ?? gateInput();
  const ctx =
    options.ctx ?? (makeToolContext({ settings: gate.settings, scope: gate.scope }).ctx as C);
  const registration = registerAll(
    pi,
    [def],
    () => ctx,
    () => gate,
  );
  const tool = pi.tools.get(def.name);
  assert.ok(tool, `registerAll did not register "${def.name}"`);
  return {
    pi,
    registration,
    tool,
    schema: tool.parameters as TSchema,
    properties: () => Object.keys((tool.parameters as { properties: object }).properties),
    async run(params, signal) {
      const result = await tool.execute(
        "call-1",
        params,
        signal,
        undefined,
        {} as ExtensionToolContext,
      );
      const first = result.content[0];
      return {
        text: first && first.type === "text" ? first.text : "",
        isError: result.isError === true,
        details: (result.details ?? {}) as Record<string, unknown>,
      };
    },
  };
}
