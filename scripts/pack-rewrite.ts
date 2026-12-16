// npm `prepack` / `postpack` for a workspace package whose manifest points at TypeScript source in
// the repository (so development, tests and git installs need no build) but whose tarball must
// point at compiled JavaScript: node refuses to type-strip files under node_modules.
//
//   node ../../scripts/pack-rewrite.ts prepack    run from the package directory by npm
//   node ../../scripts/pack-rewrite.ts postpack
//   node ../../scripts/pack-rewrite.ts refuse-publish    the `prepublishOnly` guard (below)
//
// prepack builds `dist/` with `tsc -p tsconfig.build.json`, copies the non-code assets, saves
// `package.json` to `package.json.pre-pack` and rewrites `bin` and `exports` to `dist/`. postpack
// restores the saved file and removes `dist/`. If a pack was interrupted between the two, the backup
// is still there: prepack then refuses to run, so the rewritten manifest can never be mistaken for
// the source one or backed up over the original.
//
// npm does not create a missing `--pack-destination` and fails after prepack, so postpack never runs
// and the checkout is left rewritten (#232). prepack therefore creates the destination first, and
// refuses before touching anything when it cannot. If npm fails after prepack for any other reason,
// `node ../../scripts/pack-rewrite.ts postpack` in the package directory restores the manifest.
//
// `npm publish` of a directory uploads the source `package.json` (read again after postpack), so the
// registry would list `exports` at `src/**/*.ts`, files the tarball does not ship, to CDNs and other
// tools that read registry metadata (#219). Publishing the packed tarball uploads the tarball's own
// manifest, so `prepublishOnly` (run for a directory only, never for a tarball) refuses the directory.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BACKUP = "package.json.pre-pack";
const DIST = "dist";
/** Assets the compiler does not copy, relative to `src/`. */
const ASSET_DIRS = ["definitions/agents"];

type Exports = Record<string, string | Record<string, string>>;
interface Manifest {
  bin?: string | Record<string, string>;
  exports?: Exports;
  files?: string[];
  [key: string]: unknown;
}

const toDist = (path: string): string => path.replace(/^\.\/src\//, `./${DIST}/`);

/** `bin` as name and path pairs; npm reads a string `bin` as one command named after the unscoped package. */
function binEntries(manifest: Manifest): [string, string][] {
  if (typeof manifest.bin === "string")
    return [[String(manifest.name ?? "").replace(/^@[^/]+\//, ""), manifest.bin]];
  return Object.entries(manifest.bin ?? {});
}

/**
 * The manifest as it must be packed: `exports` point at compiled files, test-only exports are dropped.
 * `bin` is kept as it is and must already name a file outside `src/`, because `npm publish` uploads
 * the source manifest, not this one, and a registry install links commands from the upload (#217).
 */
export function packedManifest(source: Manifest): Manifest {
  const packed: Manifest = { ...source };
  for (const [name, file] of binEntries(source)) {
    const path = file.replace(/^\.\//, "");
    if (path.startsWith("src/") || path.endsWith(".ts"))
      throw new Error(
        `bin["${name}"] is ${JSON.stringify(file)}, which is TypeScript source that the tarball does not ship; npm publish uploads the source manifest, so a registry install would link no \`${name}\` command. Action: point it at a JavaScript launcher outside src/ that is listed in "files", such as ./bin/${name}.js.`,
      );
  }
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
  // The guard belongs to the source manifest: a tarball is published without lifecycle scripts, and a
  // copy of it in the registry manifest would point at a script that is not in the package.
  if (source.scripts && typeof source.scripts === "object") {
    const { prepublishOnly: _guard, ...scripts } = source.scripts as Record<string, string>;
    packed.scripts = scripts;
  }
  packed.files = [
    DIST,
    ...(source.files ?? []).filter((f) => f !== "src" && !f.startsWith("!src")),
  ];
  return packed;
}

/**
 * The `bin` and `exports` targets of `manifest` that match no file in `files` (paths relative to the
 * package root, as a tarball lists them under `package/`). A `*` in an exports target matches one or
 * more characters, as node resolves it.
 */
export function missingTargets(manifest: Manifest, files: readonly string[]): string[] {
  const targets = [
    ...binEntries(manifest).map(([, file]) => file),
    ...Object.values(manifest.exports ?? {}).flatMap((t) =>
      typeof t === "string" ? [t] : Object.values(t),
    ),
  ];
  const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return targets.filter((target) => {
    const pattern = new RegExp(
      `^${target.replace(/^\.\//, "").split("*").map(escape).join(".+")}$`,
    );
    return !files.some((file) => pattern.test(file));
  });
}

/** The `prepublishOnly` refusal: cause, then the action that publishes the tarball instead. */
export function publishDirectoryRefusal(name: string, version: string): string {
  const tarball = `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
  return `Refusing to publish the package directory: npm publish uploads the source package.json, whose exports name src/**/*.ts files the tarball does not ship, so the registry metadata would disagree with the package (#219). Action: publish the packed tarball, whose manifest is the rewritten one: \`npm pack -w ${name} --pack-destination <dir>\`, then \`npm publish <dir>/${tarball}\`.`;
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

/**
 * Creates npm's `--pack-destination` if it is missing, so npm can write the tarball after prepack
 * (#232). npm passes the option to lifecycle scripts as written in `npm_config_pack_destination`,
 * relative to the directory npm was run from (`INIT_CWD`), not to the package directory.
 */
export function ensurePackDestination(
  env: { npm_config_pack_destination?: string; INIT_CWD?: string },
  cwd: string,
): void {
  const destination = env.npm_config_pack_destination;
  if (!destination) return;
  const path = resolve(env.INIT_CWD ?? cwd, destination);
  try {
    mkdirSync(path, { recursive: true });
  } catch (error) {
    throw new Error(
      `Refusing to pack: the pack destination ${path} does not exist and could not be created (${(error as Error).message}); package.json is unchanged. Action: create the directory, or pass a writable directory to --pack-destination.`,
    );
  }
}

function prepack(dir: string): void {
  const manifestPath = join(dir, "package.json");
  const backupPath = join(dir, BACKUP);
  if (existsSync(backupPath))
    throw new Error(`Refusing to pack: ${BACKUP} already exists. ${restoreHint(dir)}`);
  ensurePackDestination(process.env, process.cwd());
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
    else if (step === "refuse-publish") {
      const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        name: string;
        version: string;
      };
      throw new Error(publishDirectoryRefusal(name, version));
    } else
      throw new Error(
        `unknown step ${JSON.stringify(step)}. Action: run with prepack, postpack or refuse-publish.`,
      );
  } catch (error) {
    console.error(`pack-rewrite: ${(error as Error).message}`);
    process.exit(1);
  }
}
