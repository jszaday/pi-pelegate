import { Value } from "typebox/value";
import {
  CONSTRAINTS,
  DEFAULTS,
  FIELDS,
  FIELD_BY_KEY,
  SettingsSchema,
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
  for (const f of FIELDS) {
    values.set(f.key, structuredClone(f.default));
    sources.set(f.key, "default");
  }
  const globalLabel = origins.global ?? "the global pelegate settings";
  const projectLabel = origins.project ?? "the project pelegate settings";

  applyLayer(globalRaw, "global", globalLabel, false, values, sources, issues);
  if (projectRaw !== undefined) {
    if (projectTrusted) {
      applyLayer(projectRaw, "project", projectLabel, true, values, sources, issues);
    } else {
      issues.push({
        key: "pelegate",
        layer: "project",
        message: `${projectLabel} ignored because the project is not trusted. Trust the project in pi to apply it, or remove the pelegate key from it.`,
      });
    }
  }
  enforceConstraints(values, sources, issues, globalLabel, projectLabel);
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
    true,
  );
  enforceConstraints(values, sources, issues, "the settings snapshot", "the settings snapshot");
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
    const known = sectionName in SettingsSchema.properties;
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
      values.set(key, structuredClone(value));
      sources.set(key, layer === "snapshot" ? "global" : layer);
    }
  }
}

function enforceConstraints(
  values: Map<string, unknown>,
  sources: Map<string, Source>,
  issues: Issue[],
  globalLabel: string,
  projectLabel: string,
): void {
  for (const c of CONSTRAINTS) {
    const lo = values.get(c.lesser) as number;
    const hi = values.get(c.greater) as number;
    if (c.strict ? lo < hi : lo <= hi) continue;
    const label = (key: string) => (sources.get(key) === "project" ? projectLabel : globalLabel);
    issues.push({
      key: c.lesser,
      layer:
        sources.get(c.lesser) === "project" || sources.get(c.greater) === "project"
          ? "project"
          : "global",
      message: `"${c.lesser}" = ${lo} (from ${label(c.lesser)}) must be ${c.strict ? "less than" : "at most"} "${c.greater}" = ${hi} (from ${label(c.greater)}). Both keys were reset to their defaults; change one of them so the pair is consistent.`,
    });
    for (const key of [c.lesser, c.greater]) {
      values.set(key, structuredClone(FIELD_BY_KEY.get(key)!.default));
      sources.set(key, "default");
    }
  }
}

function build(values: Map<string, unknown>): Settings {
  const out: Record<string, Record<string, unknown>> = {};
  for (const sectionName of Object.keys(DEFAULTS)) out[sectionName] = {};
  for (const f of FIELDS) out[f.section]![f.name] = values.get(f.key);
  return out as Settings;
}
