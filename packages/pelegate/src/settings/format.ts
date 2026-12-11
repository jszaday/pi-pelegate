import { FIELDS, type Settings } from "./schema.ts";
import type { Source } from "./resolve.ts";

export interface SettingsRow {
  key: string;
  value: unknown;
  source: Source;
  default: unknown;
}

/** Rows for `/pelegate-settings`, in schema order. */
export function formatSettings(
  settings: Settings,
  sources: ReadonlyMap<string, Source>,
): SettingsRow[] {
  return FIELDS.map((f) => ({
    key: f.key,
    value: (settings as Record<string, Record<string, unknown>>)[f.section]![f.name],
    source: sources.get(f.key) ?? "default",
    default: f.default,
  }));
}
