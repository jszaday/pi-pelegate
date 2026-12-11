// Runs the architecture checks against every package's src/, the deferred-work tag check (issue-numbered tags, no TODO.md) and the
// workspace consistency check (lockstep versions, license files) against the repository; exits 1 on any finding.
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayers } from "./check-layers.ts";
import { checkLiterals } from "./check-literals.ts";
import { checkTodos } from "./check-todos.ts";
import { formatFinding } from "./check-util.ts";
import { checkWorkspace } from "./version-sync.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const findings = [
  ...packages.flatMap((pkg) => {
    const src = join(root, "packages", pkg, "src");
    return [
      ...checkLiterals(src).map((f) => ({ check: "literals", f })),
      ...checkLayers(src, undefined, { pkg }).map((f) => ({ check: "layers", f })),
    ];
  }),
  ...checkTodos(root).map((f) => ({ check: "todos", f })),
  ...checkWorkspace(root).map((f) => ({ check: "workspace", f })),
];
for (const { check, f } of findings) console.error(`[${check}] ${formatFinding(f, root)}`);
if (findings.length > 0) {
  console.error(`check failed: ${findings.length} finding(s)`);
  process.exit(1);
}
console.log("check ok: literals, layers, TODO tags and workspace consistency clean");
