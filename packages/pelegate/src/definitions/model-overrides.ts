// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: pure allowlist logic over plain model lists; startup-model capture and pi catalog access left to adapters.

import type { Settings } from "../settings/schema.ts";

export type ModelOverrideSettings = Pick<
  Settings["delegation"],
  "allowAgentModelOverrides" | "allowedAgentModels"
>;

export interface ModelRef {
  provider: string;
  id: string;
}

export const modelToken = (model: ModelRef): string => `${model.provider}/${model.id}`;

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
 * Models an assignment may request. Empty when overrides are off. Tokens that collide
 * case-insensitively are dropped (pi compares model references case-insensitively, so a public
 * token could not pick one). With `allowedAgentModels` set, only tokens matching one of its
 * patterns remain; otherwise the pi-scoped models (`scoped`, empty means no scope) bound the choice.
 */
export function allowedOverrideModels(
  available: readonly ModelRef[],
  scoped: readonly ModelRef[],
  settings: ModelOverrideSettings,
): ModelRef[] {
  if (!settings.allowAgentModelOverrides) return [];
  const configured = settings.allowedAgentModels;
  const tokenCounts = new Map<string, number>();
  for (const model of available) {
    const token = modelToken(model).toLowerCase();
    tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
  }
  return available.filter((model) => {
    const token = modelToken(model);
    if (tokenCounts.get(token.toLowerCase()) !== 1) return false;
    return configured.length > 0
      ? listAllows(configured, token)
      : scoped.length === 0 ||
          scoped.some(({ provider, id }) => provider === model.provider && id === model.id);
  });
}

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
