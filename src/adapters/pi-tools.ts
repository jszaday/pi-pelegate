// Registers ToolDefs with pi (design section 2.4). Evaluates settings-dependent schemas,
// re-registers a tool when its evaluated schema changes, and applies `enabled` gates with
// pi.setActiveTools, since pi cannot unregister a tool.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { GateInput, ToolContext, ToolDef } from "../ports/tool.ts";

/** The part of pi's ExtensionAPI this adapter uses; narrow so tests can fake it. */
export type PiToolHost = Pick<ExtensionAPI, "registerTool" | "getActiveTools" | "setActiveTools">;

/** Passed to `makeCtx` on every call. */
export interface ToolCallInfo {
  toolCallId: string;
  /** pi's context for this call; adapters capture it to keep their pi handles fresh (F3). */
  pi: ExtensionContext;
}

export interface ToolRegistration {
  /** Registered names, in registry order. */
  readonly names: readonly string[];
  /**
   * Re-evaluate schemas and gates against `gateInput()`. Call after settings resolve in
   * `session_start` and whenever settings or scope change.
   */
  refresh(): void;
}

function schemaOf<C extends ToolContext>(def: ToolDef<TSchema, C>, gate: GateInput): TSchema {
  return typeof def.parameters === "function" ? def.parameters(gate) : def.parameters;
}

/**
 * Register `defs` with pi. `makeCtx` runs at execute time (services start in `session_start`);
 * it throws with cause and action when the runtime is not ready, and pi reports that to the model.
 *
 * Gate policy: a tool whose gate is off is removed from the active set and remembered; when its
 * gate turns on it is added back. Tools the user deactivated themselves are never re-activated.
 */
export function registerAll<C extends ToolContext>(
  pi: PiToolHost,
  defs: readonly ToolDef<TSchema, C>[],
  makeCtx: (info: ToolCallInfo) => C,
  gateInput: () => GateInput,
): ToolRegistration {
  const names = defs.map((d) => d.name);
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate !== undefined)
    throw new Error(
      `tool "${duplicate}" appears twice in a pelegate tool registry; remove the duplicate registry line`,
    );

  const registeredSchema = new Map<string, string>();
  const hiddenByGate = new Set<string>();

  const register = (def: ToolDef<TSchema, C>, schema: TSchema): void => {
    pi.registerTool({
      name: def.name,
      label: def.label,
      description: def.description,
      ...(def.promptSnippet !== undefined ? { promptSnippet: def.promptSnippet } : {}),
      ...(def.promptGuidelines !== undefined
        ? { promptGuidelines: [...def.promptGuidelines] }
        : {}),
      parameters: schema,
      exposure: def.exposure ?? "direct",
      executionMode: def.executionMode ?? "sequential",
      async execute(toolCallId, params, signal, _onUpdate, ctx) {
        const result = await def.execute(params, makeCtx({ toolCallId, pi: ctx }), signal);
        return {
          content: [{ type: "text", text: result.text }],
          details: result.details ?? {},
          ...(result.isError ? { isError: true } : {}),
        };
      },
    });
    registeredSchema.set(def.name, JSON.stringify(schema));
  };

  const applyGates = (gate: GateInput): void => {
    const active = pi.getActiveTools();
    const next = new Set(active);
    for (const def of defs) {
      const on = def.enabled?.(gate) ?? true;
      if (!on && next.has(def.name)) {
        next.delete(def.name);
        hiddenByGate.add(def.name);
      } else if (on && hiddenByGate.has(def.name)) {
        next.add(def.name);
        hiddenByGate.delete(def.name);
      }
    }
    const changed = next.size !== active.length || active.some((n) => !next.has(n));
    if (changed) pi.setActiveTools([...next]);
  };

  const initial = gateInput();
  for (const def of defs) register(def, schemaOf(def, initial));
  applyGates(initial);

  return {
    names,
    refresh() {
      const gate = gateInput();
      for (const def of defs) {
        if (typeof def.parameters !== "function") continue;
        const schema = schemaOf(def, gate);
        if (registeredSchema.get(def.name) === JSON.stringify(schema)) continue;
        // Re-registering activates the tool; restore the active set so only gates decide.
        const before = pi.getActiveTools();
        register(def, schema);
        const after = pi.getActiveTools();
        if (after.length !== before.length || after.some((n) => !before.includes(n)))
          pi.setActiveTools(before);
      }
      applyGates(gate);
    },
  };
}
