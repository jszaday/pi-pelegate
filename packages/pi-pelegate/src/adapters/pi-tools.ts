// Registers ToolDefs with pi (design section 2.4). Evaluates settings-dependent schemas,
// re-registers a tool when its evaluated schema changes, and applies `enabled` gates with
// pi.setActiveTools, since pi cannot unregister a tool.
//
// R15: every name gets `tools.namePrefix`, and a name another source already registered with pi
// is skipped (pelegate's copy is not registered) and reported with both sources. pi's
// `getActiveTools`/`getAllTools` throw while extensions load, so the root calls this in
// `session_start`, after the other extensions' factories registered their tools.
//
// #155: a tool registered under a pelegate name after pelegate's own registration is observable
// only when it takes the name over. In pi 1.10.0 the registry holds one tool per name:
// `ExtensionRunner.getAllRegisteredTools` keeps the first extension in load order that
// registered a name, and `AgentSession._refreshToolRegistry` lets an SDK custom tool replace it.
// So an extension that loads later than pelegate never replaces pelegate's tool, and the registry
// does not list its shadowed copy anywhere (`getAllTools` is the only public view; pi emits no
// tool-registered event), so that case cannot be detected. An earlier-loaded extension that
// registers the name after pelegate did (for example from a command or event handler) does win,
// and `ToolInfo.sourceInfo` of `getAllTools` then names it: `recheck` compares it with the source
// seen right after pelegate registered. Reopen #155 when pi exposes shadowed registrations or a
// registration event, which would make the load-after case detectable too.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { GateInput, ToolContext, ToolDef } from "@jszaday/pelegate/ports/tool";

/**
 * The part of pi's ExtensionAPI this adapter uses; narrow so tests can fake it. `getAllTools` is
 * optional only so registry-level fakes stay small; without it no collision check runs (pi always
 * has it).
 */
export type PiToolHost = Pick<ExtensionAPI, "registerTool" | "getActiveTools" | "setActiveTools"> &
  Partial<Pick<ExtensionAPI, "getAllTools">>;

/** Passed to `makeCtx` on every call. */
export interface ToolCallInfo {
  toolCallId: string;
  /** pi's context for this call; adapters capture it to keep their pi handles fresh (F3). */
  pi: ExtensionContext;
}

/** A pelegate tool that was not registered because another source holds its name. */
export interface ToolCollision {
  /** The prefixed name pelegate wanted. */
  name: string;
  /** The other registration's source and path, as pi reports them. */
  source: string;
  /** Cause and action, ready for an alert. */
  message: string;
}

export interface RegisterOptions {
  /** `tools.namePrefix`; prepended to every name. */
  namePrefix?: string;
  /** How pelegate names itself in collision messages. */
  ownSource?: string;
}

export interface ToolRegistration {
  /** Registered (prefixed) names, in registry order; collisions excluded. */
  readonly names: readonly string[];
  /** Tools skipped because their name was taken by another source. */
  readonly collisions: readonly ToolCollision[];
  /**
   * Tools that another source took over since pelegate registered them, newly found by this call
   * (each takeover is reported once). Cheap and read-only; call it at a later lifecycle point,
   * such as the start of an agent run. Empty when pi cannot list tools.
   */
  recheck(): ToolCollision[];
  /**
   * Re-evaluate schemas and gates against `gateInput()`. Call after settings resolve in
   * `session_start` and whenever settings or scope change.
   */
  refresh(): void;
}

/** Names each host registered through this adapter, so a re-registration is not a collision. */
const ownNames = new WeakMap<object, Set<string>>();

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
  options: RegisterOptions = {},
): ToolRegistration {
  const all = defs.map((d) => d.name);
  const duplicate = all.find((n, i) => all.indexOf(n) !== i);
  if (duplicate !== undefined)
    throw new Error(
      `tool "${duplicate}" appears twice in a pelegate tool registry; remove the duplicate registry line`,
    );
  const prefix = options.namePrefix ?? "";
  const ours = ownNames.get(pi) ?? new Set<string>();
  ownNames.set(pi, ours);
  const taken = new Map<string, string>();
  for (const info of pi.getAllTools?.() ?? [])
    if (!ours.has(info.name))
      taken.set(info.name, `${info.sourceInfo.source} (${info.sourceInfo.path})`);
  const own = options.ownSource ?? "pelegate";
  const collisions: ToolCollision[] = [];
  const entries: { def: ToolDef<TSchema, C>; name: string }[] = [];
  for (const def of defs) {
    const name = `${prefix}${def.name}`;
    const other = taken.get(name);
    if (other === undefined) {
      entries.push({ def, name });
      continue;
    }
    collisions.push({
      name,
      source: other,
      message: `pelegate did not register its tool "${name}" because ${other} already registered a tool of that name; the other tool stays and pelegate's ${own} copy is unavailable. Set "tools.namePrefix" under the "pelegate" key of your global pi settings.json (for example "pg_") to rename every pelegate tool, then run /reload.`,
    });
  }
  const names = entries.map((e) => e.name);

  const registeredSchema = new Map<string, string>();
  const hiddenByGate = new Set<string>();

  const register = (def: ToolDef<TSchema, C>, name: string, schema: TSchema): void => {
    pi.registerTool({
      name,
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
    ours.add(name);
    registeredSchema.set(name, JSON.stringify(schema));
  };

  const applyGates = (gate: GateInput): void => {
    const active = pi.getActiveTools();
    const next = new Set(active);
    for (const { def, name } of entries) {
      const on = def.enabled?.(gate) ?? true;
      if (!on && next.has(name)) {
        next.delete(name);
        hiddenByGate.add(name);
      } else if (on && hiddenByGate.has(name)) {
        next.add(name);
        hiddenByGate.delete(name);
      }
    }
    const changed = next.size !== active.length || active.some((n) => !next.has(n));
    if (changed) pi.setActiveTools([...next]);
  };

  const initial = gateInput();
  for (const { def, name } of entries) register(def, name, schemaOf(def, initial));
  applyGates(initial);

  const holderOf = (info: { sourceInfo: { source: string; path: string } }): string =>
    `${info.sourceInfo.source} (${info.sourceInfo.path})`;
  // Who pi says holds each of our names right after we registered them.
  const baseline = new Map<string, string>();
  for (const info of pi.getAllTools?.() ?? [])
    if (names.includes(info.name)) baseline.set(info.name, holderOf(info));
  const reported = new Set<string>();

  return {
    names,
    collisions,
    recheck() {
      const found: ToolCollision[] = [];
      for (const info of pi.getAllTools?.() ?? []) {
        const own = baseline.get(info.name);
        if (own === undefined) continue;
        const holder = holderOf(info);
        const key = `${info.name}::${holder}`;
        if (holder === own || reported.has(key)) continue;
        reported.add(key);
        found.push({
          name: info.name,
          source: holder,
          message: `pelegate's tool "${info.name}" now resolves to ${holder}, which registered a tool of that name after pelegate did; the model's calls to "${info.name}" reach that tool, not pelegate's ${own} copy (${options.ownSource ?? "pelegate"}). Set "tools.namePrefix" under the "pelegate" key of your global pi settings.json (for example "pg_") to rename every pelegate tool, then run /reload.`,
        });
      }
      return found;
    },
    refresh() {
      const gate = gateInput();
      for (const { def, name } of entries) {
        if (typeof def.parameters !== "function") continue;
        const schema = schemaOf(def, gate);
        if (registeredSchema.get(name) === JSON.stringify(schema)) continue;
        // Re-registering activates the tool; restore the active set so only gates decide.
        const before = pi.getActiveTools();
        register(def, name, schema);
        const after = pi.getActiveTools();
        if (after.length !== before.length || after.some((n) => !before.includes(n)))
          pi.setActiveTools(before);
      }
      applyGates(gate);
    },
  };
}
