// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: budget arithmetic only, made immutable; limits come from mailbox.fanIn* settings and the pi event wiring moves to the adapter.
//
// Fan-in budget: how many records, and how many bytes, one delivery boundary (startup, turn end,
// settle) may inject from all sources together. One budget is created per boundary and threaded
// through every source so the sources share it.

import type { Settings } from "../settings/schema.ts";

export type DeliveryPhase = "startup" | "turn" | "settle";

export type FanInSettings = Pick<Settings["mailbox"], "fanInMaxBytes" | "fanInScanLimit">;

export interface DeliveryBudget {
  readonly count: number;
  readonly bytes: number;
}

export function newFanInBudget(): DeliveryBudget {
  return { count: 0, bytes: 0 };
}

const encoder = new TextEncoder();

export function utf8Bytes(content: string): number {
  return encoder.encode(content).length;
}

/**
 * Admits `bytes` when under the record cap and either the budget is empty (the first record is
 * always admitted, however large) or the total stays within the byte cap.
 */
export function admitFanIn(
  budget: DeliveryBudget,
  bytes: number,
  settings: FanInSettings,
): { admitted: boolean; budget: DeliveryBudget } {
  const refused =
    budget.count >= settings.fanInScanLimit ||
    (budget.count > 0 && budget.bytes + bytes > settings.fanInMaxBytes);
  if (refused) return { admitted: false, budget };
  return { admitted: true, budget: { count: budget.count + 1, bytes: budget.bytes + bytes } };
}

/** Gives back a record admitted but not delivered. Never goes below empty. */
export function releaseFanIn(budget: DeliveryBudget, bytes: number): DeliveryBudget {
  return { count: Math.max(0, budget.count - 1), bytes: Math.max(0, budget.bytes - bytes) };
}

/** Admits the longest prefix of `sizes` the budget allows; later records wait for the next boundary. */
export function admitPrefix(
  budget: DeliveryBudget,
  sizes: readonly number[],
  settings: FanInSettings,
): { admitted: number; budget: DeliveryBudget } {
  let current = budget;
  let admitted = 0;
  for (const size of sizes) {
    const next = admitFanIn(current, size, settings);
    if (!next.admitted) break;
    current = next.budget;
    admitted++;
  }
  return { admitted, budget: current };
}
