// The rule of the journal.mode default gate (scripts/bench/journal-default-gate.ts, #281), apart
// from the CLI so a test can drive it: per-run differences D_i in host milliseconds per owner second.
//   pass         min(D) > 0 and median(D) > spread(D), spread = max minus min over the runs
//   fail         median(D) <= 0
//   inconclusive otherwise

export type GateVerdict = "pass" | "fail" | "inconclusive";

/** The median, the mean of the two middle values for an even count. */
export function median(v: readonly number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Max minus min. */
export const spread = (v: readonly number[]): number => Math.max(...v) - Math.min(...v);

export function gateVerdict(d: readonly number[]): GateVerdict {
  if (d.length === 0) throw new Error("the gate needs at least one run");
  const m = median(d);
  if (m <= 0) return "fail";
  return Math.min(...d) > 0 && m > spread(d) ? "pass" : "inconclusive";
}
