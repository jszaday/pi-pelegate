// Runs the architecture checks against src/; exits 1 on any finding.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayers } from "./check-layers.ts";
import { checkLiterals } from "./check-literals.ts";
import { formatFinding } from "./check-util.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");
const findings = [
  ...checkLiterals(src).map((f) => ({ check: "literals", f })),
  ...checkLayers(src).map((f) => ({ check: "layers", f })),
];
for (const { check, f } of findings) console.error(`[${check}] ${formatFinding(f, root)}`);
if (findings.length > 0) {
  console.error(`check failed: ${findings.length} finding(s)`);
  process.exit(1);
}
console.log("check ok: literals and layers clean");
