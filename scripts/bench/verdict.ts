// The verdict rule, apart from the CLI so a test can drive it.

// A counter regresses when head exceeds base by more than max(TOLERANCE * base, FLOOR) per unit of
// work. See CONTRIBUTING.md, "Performance regression check", for how the values were chosen.
export const TOLERANCE = 0.1;
export const FLOOR = 0.1;

export interface ScenarioRun {
  units: number;
  counters: Record<string, number>;
  /** Wall time of the measured steps, for scenarios that time themselves; shown, never judged (timing.ts confirms). */
  wallMs?: number;
}
export interface Row {
  counter: string;
  base: number;
  head: number;
  ratio: number | null;
  verdict: "ok" | "REGRESSION" | "better";
}

export const perUnit = (r: ScenarioRun): Record<string, number> =>
  Object.fromEntries(Object.entries(r.counters).map(([k, v]) => [k, v / r.units]));

export function compare(base: ScenarioRun, head: ScenarioRun): Row[] {
  const b = perUnit(base);
  const h = perUnit(head);
  return [...new Set([...Object.keys(b), ...Object.keys(h)])].sort().map((counter) => {
    const bv = b[counter] ?? 0;
    const hv = h[counter] ?? 0;
    const margin = Math.max(TOLERANCE * bv, FLOOR);
    const verdict = hv - bv > margin ? "REGRESSION" : bv - hv > margin ? "better" : "ok";
    return { counter, base: bv, head: hv, ratio: bv === 0 ? null : hv / bv, verdict };
  });
}
