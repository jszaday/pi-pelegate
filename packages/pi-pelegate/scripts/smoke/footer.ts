// Reads the root's pelegate footer from its screen text: which agent labels it shows, and at
// what nesting depth (1 for the root's own child). Pure, so test/smoke/footer.test.ts covers it.
// A row is `<tree connectors><marker> <definition>  <label>`; depth d has 3 * (d - 1) columns of
// ancestor connectors before its own `├─`/`└─`.

const CONNECTOR_COLUMNS = 3;

/** Label -> deepest depth at which `screen` shows a footer row for it. */
export function footerDepths(
  screen: string,
  labels: readonly string[],
  definition: string,
): Map<string, number> {
  const found = new Map<string, number>();
  for (const line of screen.split("\n")) {
    const match = /^(.*?)[├└]─ \S+ (\S+) +(\S+)/u.exec(line);
    if (!match || match[2] !== definition || !labels.includes(match[3]!)) continue;
    const depth = Array.from(match[1]!).length / CONNECTOR_COLUMNS + 1;
    if (!Number.isInteger(depth)) continue;
    found.set(match[3]!, Math.max(found.get(match[3]!) ?? 0, depth));
  }
  return found;
}
