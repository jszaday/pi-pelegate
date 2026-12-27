// Runs the architecture checks against every package's src/, the real-time check on test code (a ratchet), the deferred-work tag check (issue-numbered tags, no TODO.md) and the
// workspace consistency check (lockstep versions, license files) and the doc path check (backtick-quoted paths in Markdown resolve) and the tested-pi-version check (Markdown claims match the lockfile) against the repository; exits 1 on any finding.
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDocPaths } from "./check-doc-paths.ts";
import { checkLayers } from "./check-layers.ts";
import { checkPiVersionClaims } from "./check-pi-version.ts";
import { checkLiterals } from "./check-literals.ts";
import { checkTiming } from "./check-timing.ts";
import { checkTodos } from "./check-todos.ts";
import { formatFinding } from "./check-util.ts";
import { pendingBackups, restoreHint } from "./pack-rewrite.ts";
import { checkWorkspace } from "./version-sync.ts";

// `node scripts/check.mjs [root]`: the repository root defaults to this script's parent (tests pass a temp tree).
const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..");
// An interrupted `npm pack` leaves a rewritten package.json (exports point at dist/), which would make
// every other check report misleading findings. Say what to do and stop.
const pending = pendingBackups(root);
if (pending.length > 0) {
  for (const dir of pending) console.error(`[pack] ${restoreHint(dir)}`);
  console.error("check failed: an interrupted pack left a backup; no other check was run");
  process.exit(1);
}
const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const findings = [
  ...packages.flatMap((pkg) => {
    const src = join(root, "packages", pkg, "src");
    return [
      ...checkLiterals(src).map((f) => ({ check: "literals", f })),
      ...checkLayers(src, undefined, { pkg, repoRoot: root }).map((f) => ({ check: "layers", f })),
    ];
  }),
  ...checkTiming(root).map((f) => ({ check: "timing", f })),
  ...checkTodos(root).map((f) => ({ check: "todos", f })),
  ...checkWorkspace(root).map((f) => ({ check: "workspace", f })),
  ...checkDocPaths(root).map((f) => ({ check: "doc-paths", f })),
  ...checkPiVersionClaims(root).map((f) => ({ check: "pi-version", f })),
];
for (const { check, f } of findings) console.error(`[${check}] ${formatFinding(f, root)}`);
if (findings.length > 0) {
  console.error(`check failed: ${findings.length} finding(s)`);
  process.exit(1);
}
console.log(
  "check ok: literals, layers, real-time test code, TODO tags, workspace consistency, doc paths and pi version claims clean",
);
