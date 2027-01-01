// Token counting as text, in pi's `formatTokens` style (769, 1.2k, 51k, 1.5M, 12M). Shared by the
// presentation layer (status widgets and tools) and the services layer (the result notice's
// context line), which may both import kinds but not presentation.

const THOUSAND = 1000; // pelegate-protocol: pi's formatTokens thresholds
const TEN_THOUSAND = 10000; // pelegate-protocol: pi's formatTokens thresholds
const MILLION = 1000000; // pelegate-protocol: pi's formatTokens thresholds
const TEN_MILLION = 10000000; // pelegate-protocol: pi's formatTokens thresholds

/** pi's `formatTokens`: 769, 1.2k, 51k, 1.5M, 12M. */
export function formatTokens(count: number): string {
  if (count < THOUSAND) return count.toString();
  if (count < TEN_THOUSAND) return `${(count / THOUSAND).toFixed(1)}k`;
  if (count < MILLION) return `${Math.round(count / THOUSAND)}k`;
  if (count < TEN_MILLION) return `${(count / MILLION).toFixed(1)}M`;
  return `${Math.round(count / MILLION)}M`;
}
