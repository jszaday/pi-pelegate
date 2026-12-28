import { Value } from "typebox/value";
import {
  CONSTRAINTS,
  constraintNeed,
  DEFAULTS,
  FIELDS,
  FIELD_BY_KEY,
  SettingsSchema,
  type Constraint,
  type Field,
  type Settings,
} from "./schema.ts";

export type Source = "default" | "global" | "project";
export type LayerName = Exclude<Source, "default"> | "snapshot";

export interface Issue {
  /** Dotted key path, or the section/`pelegate` for structural problems. */
  key: string;
  layer: LayerName;
  message: string;
}

/** Per key, the valid values each layer supplied, lowest layer first (for per-layer constraint fallback). */
type Stacks = Map<string, { source: Source; value: unknown }[]>;

export interface Resolved {
  settings: Settings;
  sources: Map<string, Source>;
  issues: Issue[];
}

/** Human labels for where each layer came from, used in messages. */
export interface Origins {
  global?: string;
  project?: string;
}

/**
 * Invalid-value policy: a bad key falls back to the next-lower layer's value (ultimately the default)
 * and is reported as an issue; the rest of the load proceeds. One typo must not disable delegation,
 * and the issues are surfaced by the caller so nothing is silent.
 */
export function resolveSettings(
  globalRaw: unknown,
  projectRaw: unknown | undefined,
  projectTrusted: boolean,
  origins: Origins = {},
): Resolved {
  const issues: Issue[] = [];
  const values = new Map<string, unknown>();
  const sources = new Map<string, Source>();
  const stacks: Stacks = new Map();
  for (const f of FIELDS) {
    values.set(f.key, structuredClone(f.default));
    sources.set(f.key, "default");
  }
  const globalLabel = origins.global ?? "the global pelegate settings";
  const projectLabel = origins.project ?? "the project pelegate settings";

  applyLayer(globalRaw, "global", globalLabel, false, values, sources, issues, stacks);
  if (projectRaw !== undefined) {
    if (projectTrusted) {
      applyLayer(projectRaw, "project", projectLabel, true, values, sources, issues, stacks);
    } else {
      issues.push({
        key: "pelegate",
        layer: "project",
        message: `${projectLabel} ignored because the project is not trusted. Trust the project in pi to apply it, or remove the pelegate key from it.`,
      });
    }
  }
  enforceConstraints(values, sources, stacks, issues, globalLabel, projectLabel);
  return { settings: build(values), sources, issues };
}

/**
 * Validates a settings snapshot (see `serializeSettings`) with the same schema. Every key is
 * accepted from the snapshot regardless of projectOverridable: the owner already enforced that.
 */
export function settingsFromSnapshot(raw: unknown): { settings: Settings; issues: Issue[] } {
  const issues: Issue[] = [];
  const values = new Map<string, unknown>();
  const sources = new Map<string, Source>();
  const stacks: Stacks = new Map();
  for (const f of FIELDS) {
    values.set(f.key, structuredClone(f.default));
    sources.set(f.key, "default");
  }
  applyLayer(
    raw,
    "snapshot",
    "the settings snapshot in the mailbox bootstrap",
    false,
    values,
    sources,
    issues,
    stacks,
    true,
  );
  enforceConstraints(
    values,
    sources,
    stacks,
    issues,
    "the settings snapshot",
    "the settings snapshot",
  );
  return { settings: build(values), issues };
}

/** A plain JSON-safe copy for the mailbox bootstrap. */
export function serializeSettings(settings: Settings): unknown {
  return structuredClone(settings);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function boundsText(f: Field): string {
  const { minimum, maximum, unit } = f.schema;
  const kind = (f.schema as { type?: string }).type;
  const base = kind === "integer" ? "an integer" : `a ${String(kind)}`;
  if (minimum !== undefined && maximum !== undefined) {
    return `${base} between ${minimum} and ${maximum}${unit ? ` ${unit}` : ""}`;
  }
  return base;
}

function applyLayer(
  raw: unknown,
  layer: LayerName,
  label: string,
  isProject: boolean,
  values: Map<string, unknown>,
  sources: Map<string, Source>,
  issues: Issue[],
  stacks: Stacks,
  allowNonOverridable = false,
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    issues.push({
      key: "pelegate",
      layer,
      message: `${label}: expected an object under the "pelegate" key, got ${JSON.stringify(raw)}. Replace it with an object of sections, or remove it.`,
    });
    return;
  }
  for (const [sectionName, sectionRaw] of Object.entries(raw)) {
    const known = Object.hasOwn(SettingsSchema.properties, sectionName);
    if (!known) {
      issues.push({
        key: sectionName,
        layer,
        message: `${label}: unknown section "${sectionName}" ignored. Remove it or fix the spelling; see docs/settings.md for valid sections.`,
      });
      continue;
    }
    if (!isRecord(sectionRaw)) {
      issues.push({
        key: sectionName,
        layer,
        message: `${label}: "${sectionName}" must be an object, got ${JSON.stringify(sectionRaw)}. Replace it with an object of keys, or remove it.`,
      });
      continue;
    }
    for (const [name, value] of Object.entries(sectionRaw)) {
      const key = `${sectionName}.${name}`;
      const field = FIELD_BY_KEY.get(key);
      if (!field) {
        issues.push({
          key,
          layer,
          message: `${label}: unknown key "${key}" ignored. Remove it or fix the spelling; see docs/settings.md for valid keys.`,
        });
        continue;
      }
      if (isProject && !allowNonOverridable && !field.projectOverridable) {
        issues.push({
          key,
          layer,
          message: `${label}: "${key}" ignored because it is not project-overridable (a project file must not change security or machine-level settings). Move it to the global pelegate settings.`,
        });
        continue;
      }
      if (!Value.Check(field.schema, value)) {
        const reason = [...Value.Errors(field.schema, value)][0]?.message ?? "invalid";
        issues.push({
          key,
          layer,
          message: `${label}: "${key}" = ${JSON.stringify(value)} is invalid (${reason}); expected ${boundsText(field)}. Using ${JSON.stringify(values.get(key))} instead; change the value in ${label}.`,
        });
        continue;
      }
      const { entryNames } = field.schema as { entryNames?: readonly string[] };
      for (const entry of entryNames ? (value as string[]) : []) {
        if (entryNames!.includes(entry.split("=")[0]!.trim())) continue;
        issues.push({
          key,
          layer,
          message: `${label}: "${key}" entry ${JSON.stringify(entry)} is ignored because it names no known word; the words are ${entryNames!.join(", ")}. Fix or remove it in ${label}.`,
        });
      }
      const source = layer === "snapshot" ? "global" : layer;
      values.set(key, structuredClone(value));
      sources.set(key, source);
      const stack = stacks.get(key) ?? [];
      stack.push({ source, value: structuredClone(value) });
      stacks.set(key, stack);
    }
  }
}

function enforceConstraints(
  values: Map<string, unknown>,
  sources: Map<string, Source>,
  stacks: Stacks,
  issues: Issue[],
  globalLabel: string,
  projectLabel: string,
): void {
  const labelOf = (source: Source) => (source === "project" ? projectLabel : globalLabel);
  for (const c of CONSTRAINTS) {
    // Drop the offending value(s) of the highest layer involved, project then global, until the pair is
    // valid; if only defaults remain the pair is valid by construction (checked by the schema test).
    for (;;) {
      const lo = values.get(c.lesser) as number;
      const hi = values.get(c.greater) as number;
      const need = constraintNeed(c, (key) => values.get(key) as number);
      if (c.strict ? need < hi : need <= hi) break;
      if (c.adjust) {
        adjustPair(c, lo, hi, need, values, sources, issues, labelOf);
        break;
      }
      // A lesser-only pair guards a value the user set. The default stays: a user who tuned the
      // greater key down keeps it, and the runtime clamps the lesser (argsLimitBytes).
      if (c.lesserOnly && lo === FIELD_BY_KEY.get(c.lesser)!.default) break;
      const third = c.timesKey ? [c.timesKey] : [];
      const times = c.timesKey
        ? ` times "${c.timesKey}" = ${values.get(c.timesKey) as number}`
        : "";
      const pair = c.lesserOnly ? [c.lesser] : [c.lesser, c.greater, ...third];
      const top = pair.some((k) => sources.get(k) === "project") ? "project" : "global";
      const dropped = pair.filter((k) => sources.get(k) === top);
      if (dropped.length === 0) break;
      const parts: string[] = [];
      let allDefault = true;
      for (const key of dropped) {
        const stack = stacks.get(key) ?? [];
        const was = values.get(key);
        stack.pop();
        const below = stack[stack.length - 1];
        const next = below ? below.value : FIELD_BY_KEY.get(key)!.default;
        if (below) allDefault = false;
        values.set(key, structuredClone(next));
        sources.set(key, below ? below.source : "default");
        parts.push(
          `dropped "${key}" = ${JSON.stringify(was)} (from ${labelOf(top)}), now ${JSON.stringify(next)} (${below ? below.source : "default"})`,
        );
      }
      issues.push({
        key: c.lesser,
        layer: top,
        message: `"${c.lesser}" = ${lo}${times}${c.reserve ? ` (plus ${c.reserve} reserved)` : ""} must be ${c.strict ? "less than" : "at most"} "${c.greater}" = ${hi}: ${parts.join("; ")}.${allDefault ? " The keys were reset to their defaults;" : ""} Change a value in ${labelOf(top)} so the pair is consistent.`,
      });
    }
  }
}

/**
 * Moves one side of a broken pair to the nearest value that satisfies it. The key keeps the layer
 * that set it (the layer of the pair's other key when it was the default), and the issue names the
 * value, the rule and the action.
 */
function adjustPair(
  c: Constraint,
  lo: number,
  hi: number,
  need: number,
  values: Map<string, unknown>,
  sources: Map<string, Source>,
  issues: Issue[],
  labelOf: (source: Source) => string,
): void {
  const factor = c.factor ?? 1;
  const reserve = c.reserve ?? 0;
  const moved = c.adjust === "greater" ? c.greater : c.lesser;
  const other = c.adjust === "greater" ? c.lesser : c.greater;
  const next = c.adjust === "greater" ? need : Math.floor((hi - reserve) / factor);
  // Both default means the pair is valid by construction (a test checks it), so layer is never
  // "default" here.
  const sourceOf = (key: string) => sources.get(key) ?? "default";
  const layer: Source = sourceOf(moved) !== "default" ? sourceOf(moved) : sourceOf(other);
  values.set(moved, next);
  sources.set(moved, layer);
  const times = factor === 1 ? "" : `${factor} x `;
  const plus = reserve ? ` + ${reserve}` : "";
  issues.push({
    key: moved,
    layer: layer === "default" ? "global" : layer,
    message: `"${c.lesser}" = ${lo} needs "${c.greater}" = ${hi} to be at least ${times}"${c.lesser}"${plus}: "${moved}" was ${c.adjust === "greater" ? "raised" : "lowered"} to ${next}. Set both values in ${labelOf(layer)} so the pair is consistent.`,
  });
}

function build(values: Map<string, unknown>): Settings {
  const out: Record<string, Record<string, unknown>> = {};
  for (const sectionName of Object.keys(DEFAULTS)) out[sectionName] = {};
  for (const f of FIELDS) out[f.section]![f.name] = values.get(f.key);
  return out as Settings;
}
