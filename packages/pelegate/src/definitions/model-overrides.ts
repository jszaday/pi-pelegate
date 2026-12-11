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
 * Models an assignment may request. Empty when overrides are off. Tokens that collide
 * case-insensitively are dropped (pi compares model references case-insensitively, so a public
 * token could not pick one). With `allowedAgentModels` set, only listed tokens remain; otherwise the
 * pi-scoped models (`scoped`, empty means no scope) bound the choice.
 */
export function allowedOverrideModels(
  available: readonly ModelRef[],
  scoped: readonly ModelRef[],
  settings: ModelOverrideSettings,
): ModelRef[] {
  if (!settings.allowAgentModelOverrides) return [];
  const configured = new Set(settings.allowedAgentModels);
  const tokenCounts = new Map<string, number>();
  for (const model of available) {
    const token = modelToken(model).toLowerCase();
    tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
  }
  return available.filter((model) => {
    const token = modelToken(model);
    if (tokenCounts.get(token.toLowerCase()) !== 1) return false;
    return configured.size > 0
      ? configured.has(token)
      : scoped.length === 0 ||
          scoped.some(({ provider, id }) => provider === model.provider && id === model.id);
  });
}

/**
 * Throws unless an assignment may request `model` under `settings`. This checks the settings gate
 * and the `allowedAgentModels` list; whether the model exists in the catalog is pi's concern at
 * child start.
 */
export function assertModelOverrideAllowed(model: string, settings: ModelOverrideSettings): void {
  if (!settings.allowAgentModelOverrides)
    throw new Error(
      `Model override ${JSON.stringify(model)} refused: delegation.allowAgentModelOverrides is false. Omit the model to use the definition's model, or set delegation.allowAgentModelOverrides to true in your global pelegate settings.`,
    );
  const allowed = settings.allowedAgentModels;
  if (allowed.length > 0 && !allowed.includes(model))
    throw new Error(
      `Model override ${JSON.stringify(model)} refused: it is not in delegation.allowedAgentModels (${allowed.join(", ")}). Pick one of those, or add it to delegation.allowedAgentModels in your global pelegate settings.`,
    );
}
