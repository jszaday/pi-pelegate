// Tested-version claims (#132): the Markdown must not name a tested pi version other than the one the lockfile pins, which is what CI runs.
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type Finding, lineCol } from "./check-util.ts";
import { HISTORICAL, listMarkdown } from "./check-doc-paths.ts";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** The version the lockfile pins for pi, or undefined when the lockfile has no entry. */
export function pinnedPiVersion(root: string): string | undefined {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  return lock.packages?.[`node_modules/${PI_PACKAGE}`]?.version;
}

// A sentence about what is tested or smoke-run that names a pi version.
const TESTED_CLAIM = /\b(?:tests?|tested|smoke)\b[^\n.]*?\bpi (\d+\.\d+\.\d+)/gi;

/** The README and design doc, and the Unreleased changelog section, must not claim another tested pi. */
export function checkPiVersionClaims(root: string): Finding[] {
  const lockfile = join(root, "package-lock.json");
  // A tree without a lockfile (a fixture, a tarball) has nothing CI pins, so there is no claim to compare.
  if (!existsSync(lockfile)) return [];
  const pinned = pinnedPiVersion(root);
  if (pinned === undefined)
    return [
      {
        file: lockfile,
        line: 1,
        col: 1,
        message: `no ${PI_PACKAGE} entry in the lockfile, so tested-version claims cannot be checked: run npm install to restore it, or update the entry name in scripts/check-pi-version.ts.`,
      },
    ];
  const findings: Finding[] = [];
  for (const file of listMarkdown(root)) {
    const rel = relative(root, file);
    if (HISTORICAL.has(rel) && !rel.endsWith("CHANGELOG.md")) continue;
    let source = readFileSync(file, "utf8");
    if (rel.endsWith("CHANGELOG.md")) {
      // Released sections state what was true then; only Unreleased is a live claim.
      const start = source.indexOf("## [Unreleased]");
      if (start === -1) continue;
      const end = source.indexOf("\n## [", start + 1);
      source =
        source.slice(0, start).replace(/[^\n]/g, " ") +
        source.slice(start, end === -1 ? undefined : end) +
        (end === -1 ? "" : source.slice(end).replace(/[^\n]/g, " "));
    }
    for (const m of source.matchAll(TESTED_CLAIM)) {
      if (m[1] === pinned) continue;
      const { line, col } = lineCol(source, m.index);
      findings.push({
        file,
        line,
        col,
        message: `claims pi ${m[1]} is tested, but the lockfile pins ${PI_PACKAGE} ${pinned}, the version CI runs: change the claim to ${pinned}, or bump the pinned version.`,
      });
    }
  }
  return findings;
}
