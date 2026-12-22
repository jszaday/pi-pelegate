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
  /** Samples in ms of waits that delay a person, by step (#388); judged by `compareLatency`. */
  latencyMs?: Record<string, number[]>;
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

export function quantile(sorted: readonly number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}
export const sortedCopy = (values: readonly number[]): number[] =>
  [...values].sort((a, b) => a - b);
export const median = (values: readonly number[]): number => quantile(sortedCopy(values), 0.5);

// A latency regresses when the bulk of the two sides' samples is far apart: head's lower quartile
// is above base's upper quartile by more than max(TOLERANCE * base's median, LATENCY_FLOOR_MS).
// Quartiles on both sides, as timing.ts compares its CPU times, so one stray sample (of five or
// more) on either side neither hides a regression nor makes one. It is meant for a wait someone
// added (a window, a poll interval), which nearly every sample of a step pays, not for a few ms of
// cost, nor for a wait only some samples of a step pay: give that situation a step of its own. See
// CONTRIBUTING.md for the measured noise behind the floor.
export const LATENCY_FLOOR_MS = 30;

export interface LatencySpread {
  n: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
}
export interface LatencyRow {
  step: string;
  /** Undefined when that side has no sample of the step. */
  base?: LatencySpread;
  head?: LatencySpread;
  verdict: Row["verdict"] | "one side only";
}

export function spread(samples: readonly number[]): LatencySpread {
  const sorted = sortedCopy(samples);
  return {
    n: sorted.length,
    min: sorted[0]!,
    q1: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    q3: quantile(sorted, 0.75),
    max: sorted.at(-1)!,
  };
}

/** One row per step that either side sampled. */
export function compareLatency(base: ScenarioRun, head: ScenarioRun): LatencyRow[] {
  const spreads = (run: ScenarioRun): Record<string, LatencySpread> =>
    Object.fromEntries(
      Object.entries(run.latencyMs ?? {})
        .filter(([, samples]) => samples.length > 0)
        .map(([step, samples]) => [step, spread(samples)]),
    );
  const b = spreads(base);
  const h = spreads(head);
  const apart = (slow: LatencySpread, fast: LatencySpread): boolean =>
    slow.q1 - fast.q3 > Math.max(TOLERANCE * fast.median, LATENCY_FLOOR_MS);
  return [...new Set([...Object.keys(b), ...Object.keys(h)])].sort().map((step) => {
    const [from, to] = [b[step], h[step]];
    if (from === undefined || to === undefined)
      return {
        step,
        ...(from ? { base: from } : {}),
        ...(to ? { head: to } : {}),
        verdict: "one side only",
      };
    return {
      step,
      base: from,
      head: to,
      verdict: apart(to, from) ? "REGRESSION" : apart(from, to) ? "better" : "ok",
    };
  });
}
