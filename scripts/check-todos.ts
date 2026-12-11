// Deferred-work tags in code point at GitHub issues:
// - every tag written as MARK(...) in packages/, scripts/ or test/ must be MARK(#<issue number>);
//   any other form (a word tag, an empty tag, a non-numeric reference) is a finding;
// - the retired TODO.md ledger must not exist: deferred work lives in issues.
// The marker is assembled from parts so this file does not tag itself.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Finding, lineCol } from "./check-util.ts";

const MARK = ["TO", "DO"].join("");
const BAD_TAG = new RegExp(`${MARK}\\((?!#\\d+\\))[^)\\n]*\\)?`, "g");
const LEDGER = `${MARK}.md`;
const SCANNED = ["packages", "scripts", "test"];
const EXTENSIONS = [".ts", ".mjs"];

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist") out.push(...listFiles(full));
    } else if (entry.isFile() && EXTENSIONS.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out.sort();
}

/** Checks the repository at `root` (it holds the scanned directories). */
export function checkTodos(root: string): Finding[] {
  const findings: Finding[] = [];
  const ledger = join(root, LEDGER);
  if (existsSync(ledger))
    findings.push({
      file: ledger,
      line: 1,
      col: 1,
      message: `${LEDGER} is retired: file each deferred item as a GitHub issue, tag the code ${MARK}(#<issue>), and delete the file.`,
    });
  for (const dir of SCANNED) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    for (const file of listFiles(base)) {
      const source = readFileSync(file, "utf8");
      for (const m of source.matchAll(BAD_TAG)) {
        const { line, col } = lineCol(source, m.index);
        findings.push({
          file,
          line,
          col,
          message: `${m[0]} is not a tracked tag: file a GitHub issue and write ${MARK}(#<issue>) (digits only), or remove the tag if the work is done.`,
        });
      }
    }
  }
  return findings;
}
