// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: pure allowlist logic over plain model lists; startup-model capture and pi catalog access left to adapters.

import type { Settings } from "../settings/schema.ts";

export type ModelOverrideSettings = Pick<
  Settings["delegation"],
  "allowAgentModelOverrides" | "allowedAgentModels"
>;

/**
 * Whether `model` matches an `allowedAgentModels` pattern. `*` matches any run of characters,
 * `/` included (`anthropic/*`, `*haiku*`); every other character is literal and the match is
 * case-sensitive, so an entry without `*` is an exact id.
 */
export function matchesModelPattern(pattern: string, model: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === model;
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  if (model.length < first.length + last.length) return false;
  if (!model.startsWith(first) || !model.endsWith(last)) return false;
  let at = first.length;
  const end = model.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const found = model.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

/** Whether the allowlist admits `model`: any model when it is empty, else one pattern must match. */
const listAllows = (patterns: readonly string[], model: string): boolean =>
  patterns.length === 0 || patterns.some((pattern) => matchesModelPattern(pattern, model));

/**
 * Throws unless an assignment may request `model` under `settings`. This checks the settings gate
 * and the `allowedAgentModels` patterns; whether the model exists in the catalog is pi's concern at
 * child start.
 */
export function assertModelOverrideAllowed(model: string, settings: ModelOverrideSettings): void {
  if (!settings.allowAgentModelOverrides)
    throw new Error(
      `Model override ${JSON.stringify(model)} refused: delegation.allowAgentModelOverrides is false. Omit the model to use the definition's model, or ask the user to set delegation.allowAgentModelOverrides to true in their global (not project) pelegate settings.`,
    );
  if (!listAllows(settings.allowedAgentModels, model))
    throw new Error(
      `Model override ${JSON.stringify(model)} refused: it is not in delegation.allowedAgentModels, which has the patterns ${settings.allowedAgentModels.join(", ")} (* matches any run of characters). Add a matching pattern to delegation.allowedAgentModels in the global (not project) pelegate settings, or omit the model to use the default.`,
    );
}
