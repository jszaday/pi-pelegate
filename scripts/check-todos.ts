// TODO-tag parity between code and the TODO.md ledger:
// - every tag written as MARK(tag) in src/, scripts/ or test/ has exactly one TODO.md entry headed
//   `## P<n>: \`tag\``;
// - every such tagged entry has at least one code site.
// Entries whose heading is not exactly a priority and one backticked tag (for example
// "## P2: ssh and cross-machine peers") are untagged and exempt.
// The marker is assembled from parts so this file does not tag itself.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Finding, lineCol } from "./check-util.ts";

const MARK = ["TO", "DO"].join("");
const TAG = new RegExp(`${MARK}\\(([a-z0-9][a-z0-9-]*)\\)`, "g");
const ENTRY = /^## P\d: `([a-z0-9][a-z0-9-]*)`\s*$/gm;
const SCANNED = ["src", "scripts", "test"];
const EXTENSIONS = [".ts", ".mjs"];

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") out.push(...listFiles(full));
    } else if (entry.isFile() && EXTENSIONS.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out.sort();
}

/** Checks the repository at `root` (it holds TODO.md and the scanned directories). */
export function checkTodos(root: string): Finding[] {
  const ledger = join(root, "TODO.md");
  const sites = new Map<string, Finding[]>();
  for (const dir of SCANNED) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    for (const file of listFiles(base)) {
      const source = readFileSync(file, "utf8");
      for (const m of source.matchAll(TAG)) {
        const { line, col } = lineCol(source, m.index);
        const list = sites.get(m[1]!) ?? [];
        list.push({ file, line, col, message: "" });
        sites.set(m[1]!, list);
      }
    }
  }
  const text = existsSync(ledger) ? readFileSync(ledger, "utf8") : "";
  const entries = new Map<string, Finding[]>();
  for (const m of text.matchAll(ENTRY)) {
    const { line, col } = lineCol(text, m.index);
    const list = entries.get(m[1]!) ?? [];
    list.push({ file: ledger, line, col, message: "" });
    entries.set(m[1]!, list);
  }
  const findings: Finding[] = [];
  for (const [tag, at] of sites) {
    if (entries.has(tag)) continue;
    for (const site of at)
      findings.push({
        ...site,
        message: `${MARK}(${tag}) has no TODO.md entry: add "## P<n>: \`${tag}\`" with the current behavior, the trigger and a pointer here, or remove the tag if the work is done.`,
      });
  }
  for (const [tag, at] of entries) {
    if (at.length > 1)
      for (const entry of at.slice(1))
        findings.push({
          ...entry,
          message: `TODO.md has ${at.length} entries for \`${tag}\`: merge them into one (first at line ${at[0]!.line}).`,
        });
    if (!sites.has(tag))
      findings.push({
        ...at[0]!,
        message: `TODO.md entry \`${tag}\` has no ${MARK}(${tag}) in ${SCANNED.join("/, ")}/: remove the entry if the work is done, or tag the code it concerns.`,
      });
  }
  return findings;
}
