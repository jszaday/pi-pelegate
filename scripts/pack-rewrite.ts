// npm `prepack` / `postpack` for a workspace package whose manifest points at TypeScript source in
// the repository (so development, tests and git installs need no build) but whose tarball must
// point at compiled JavaScript: node refuses to type-strip files under node_modules.
//
//   node ../../scripts/pack-rewrite.ts prepack    run from the package directory by npm
//   node ../../scripts/pack-rewrite.ts postpack
//
// prepack builds `dist/` with `tsc -p tsconfig.build.json`, copies the non-code assets, saves
// `package.json` to `package.json.pre-pack` and rewrites `bin` and `exports` to `dist/`. postpack
// restores the saved file and removes `dist/`. If a pack was interrupted between the two, the backup
// is still there: prepack then refuses to run, so the rewritten manifest can never be mistaken for
// the source one or backed up over the original.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BACKUP = "package.json.pre-pack";
const DIST = "dist";
/** Assets the compiler does not copy, relative to `src/`. */
const ASSET_DIRS = ["definitions/agents"];

type Exports = Record<string, string | Record<string, string>>;
interface Manifest {
  bin?: Record<string, string>;
  exports?: Exports;
  files?: string[];
  [key: string]: unknown;
}

const toDist = (path: string): string => path.replace(/^\.\/src\//, `./${DIST}/`);

/** The manifest as it must be packed: `bin` and `exports` point at compiled files, test-only exports are dropped. */
export function packedManifest(source: Manifest): Manifest {
  const packed: Manifest = { ...source };
  if (source.bin)
    packed.bin = Object.fromEntries(
      Object.entries(source.bin).map(([name, file]) => [
        name,
        toDist(file).replace(/\.ts$/, ".js"),
      ]),
    );
  if (source.exports) {
    const exportsOut: Exports = {};
    for (const [key, target] of Object.entries(source.exports)) {
      if (typeof target !== "string")
        throw new Error(
          `exports["${key}"] must be a string in the source manifest, got an object. Action: keep the source manifest in plain string form.`,
        );
      if (target.endsWith(".json")) exportsOut[key] = target;
      else if (target.startsWith("./src/") && target.endsWith(".ts"))
        exportsOut[key] = {
          types: toDist(target).replace(/\.ts$/, ".d.ts"),
          default: toDist(target).replace(/\.ts$/, ".js"),
        };
      // Anything else (`./testing/*` points at test helpers) is not part of the packed package.
    }
    packed.exports = exportsOut;
  }
  packed.files = [
    DIST,
    ...(source.files ?? []).filter((f) => f !== "src" && !f.startsWith("!src")),
  ];
  return packed;
}

/** Package directories under `root` with a backup left by an interrupted pack. */
export function pendingBackups(root: string): string[] {
  const packages = join(root, "packages");
  if (!existsSync(packages)) return [];
  return readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(packages, entry.name, BACKUP)))
    .map((entry) => join(packages, entry.name));
}

export function restoreHint(dir: string): string {
  return `Action: the previous pack left ${join(dir, BACKUP)} behind, so ${join(dir, "package.json")} may be the rewritten copy. Run \`git diff ${join(dir, "package.json")}\`; then \`mv ${BACKUP} package.json\` in ${dir} to restore the source manifest, delete ${DIST}/, and pack again.`;
}

function prepack(dir: string): void {
  const manifestPath = join(dir, "package.json");
  const backupPath = join(dir, BACKUP);
  if (existsSync(backupPath))
    throw new Error(`Refusing to pack: ${BACKUP} already exists. ${restoreHint(dir)}`);
  const original = readFileSync(manifestPath, "utf8");
  const packed = packedManifest(JSON.parse(original) as Manifest);
  writeFileSync(backupPath, original);
  try {
    rmSync(join(dir, DIST), { recursive: true, force: true });
    const tsc = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", ".bin", "tsc");
    const build = spawnSync(tsc, ["-p", "tsconfig.build.json"], { cwd: dir, stdio: "inherit" });
    if (build.status !== 0)
      throw new Error(
        `tsc failed with status ${build.status}. Action: fix the type errors above; package.json is unchanged.`,
      );
    for (const asset of ASSET_DIRS)
      cpSync(join(dir, "src", asset), join(dir, DIST, asset), { recursive: true });
    writeFileSync(manifestPath, `${JSON.stringify(packed, null, 2)}\n`);
  } catch (error) {
    // Nothing was rewritten yet or the write failed: put the original back and drop the backup.
    writeFileSync(manifestPath, original);
    rmSync(backupPath, { force: true });
    rmSync(join(dir, DIST), { recursive: true, force: true });
    throw error;
  }
}

function postpack(dir: string): void {
  const backupPath = join(dir, BACKUP);
  if (!existsSync(backupPath)) {
    console.warn(
      `pack-rewrite: no ${BACKUP} in ${dir}; package.json was not rewritten, nothing to restore.`,
    );
    return;
  }
  renameSync(backupPath, join(dir, "package.json"));
  rmSync(join(dir, DIST), { recursive: true, force: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [step] = process.argv.slice(2);
  const dir = process.cwd();
  try {
    if (step === "prepack") prepack(dir);
    else if (step === "postpack") postpack(dir);
    else
      throw new Error(
        `unknown step ${JSON.stringify(step)}. Action: run with prepack or postpack.`,
      );
  } catch (error) {
    console.error(`pack-rewrite: ${(error as Error).message}`);
    process.exit(1);
  }
}
