// Lockstep versions for the workspace packages.
//   node scripts/version-sync.ts <version>   set the version of the root and every package, and the
//                                            exact `pelegate` pin in pi-pelegate and the Claude
//                                            Code plugin manifest, and copy the root changelog
//   node scripts/version-sync.ts             print the current versions
// `checkWorkspace` (run by `npm run check`) fails when they disagree, when a package's LICENSE,
// NOTICE or CHANGELOG.md differs from the root copy that GitHub and npm readers see, or when it has
// no README.md of its own (npm shows it on the package page).
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { type Finding } from "./check-util.ts";

const PINNED = { pkg: "pi-pelegate", dependency: "@jszaday/pelegate" };
const CHANGELOG = "CHANGELOG.md";
const COPIED_FILES = ["LICENSE", "NOTICE", CHANGELOG];
/** Files a package must have of its own, because npm shows its README on the package page. */
const OWN_FILES = ["README.md"];
/** Semantic Versioning 2.0.0: a release, optional prerelease and optional build metadata. */
export const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
/** The Claude Code plugin ships inside `pelegate`, and its manifest advertises the release too. */
const PLUGIN_MANIFEST = join(
  "packages",
  "pelegate",
  "claude-plugin",
  ".claude-plugin",
  "plugin.json",
);

interface Manifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  [key: string]: unknown;
}

const read = (path: string): Manifest => JSON.parse(readFileSync(path, "utf8")) as Manifest;
const write = (path: string, manifest: Manifest) =>
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);

/**
 * Set the top-level `version` of a hand-formatted JSON file by replacing only that value in its
 * text, so the rest keeps the layout the formatter gave it (#165): re-serializing would expand the
 * one-line objects and arrays that oxfmt keeps, and leave the tree failing `format:check`. The
 * result is parsed back and compared, so a file this cannot edit in place fails loudly instead of
 * being written wrong.
 */
export function withVersion(path: string, text: string, version: string): string {
  // A byte order mark is refused, like `read` does for the other manifests: JSON.parse rejects it
  // and editing around it would need the marker preserved by hand for no gain.
  if (text.charCodeAt(0) === 0xfeff)
    throw new Error(
      `${path}: starts with a UTF-8 byte order mark, which JSON does not allow. Action: remove the mark (save the file as UTF-8 without BOM), then rerun.`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${path}: is not valid JSON (${(error as Error).message}). Action: fix the file so it parses, then rerun.`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(
      `${path}: must be a JSON object with a top-level "version" string, but holds ${parsed === null ? "null" : Array.isArray(parsed) ? "an array" : `a ${typeof parsed}`}. Action: make the file a JSON object, then rerun.`,
    );
  if (typeof (parsed as Manifest).version !== "string")
    throw new Error(
      `${path}: its top-level "version" is ${"version" in parsed ? "not a string" : "missing"}. Action: set it to a version string such as "0.1.0", then rerun.`,
    );
  const wanted = { ...(parsed as Manifest), version };
  const edited = text.replace(
    /("version"\s*:\s*)"(?:[^"\\]|\\.)*"/,
    (_, key: string) => `${key}${JSON.stringify(version)}`,
  );
  if (!isDeepStrictEqual(JSON.parse(edited), wanted))
    throw new Error(
      `${path}: could not set its top-level "version" in place. Action: give it a top-level "version" field before its other "version" keys, then rerun.`,
    );
  return edited;
}

function packageDirs(root: string): string[] {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Findings for disagreeing versions, a loose `pelegate` pin, or license files that drifted from the root. */
export function checkWorkspace(root: string): Finding[] {
  const findings: Finding[] = [];
  const at = (file: string, message: string) => findings.push({ file, line: 1, col: 1, message });
  const rootFile = join(root, "package.json");
  const version = read(rootFile).version;
  for (const dir of packageDirs(root)) {
    const file = join(root, "packages", dir, "package.json");
    const manifest = read(file);
    if (manifest.version !== version)
      at(
        file,
        `version ${manifest.version} differs from the root's ${version}; run \`npm run version:sync -- ${version}\` (or the intended version)`,
      );
    if (dir === PINNED.pkg && manifest.dependencies?.[PINNED.dependency] !== version)
      at(
        file,
        `dependency ${PINNED.dependency} is ${manifest.dependencies?.[PINNED.dependency]}, not exactly ${version}; run \`npm run version:sync -- ${version}\``,
      );
    if (dir === "pelegate") {
      const pluginFile = join(root, PLUGIN_MANIFEST);
      let pluginVersion: string | undefined;
      try {
        pluginVersion = read(pluginFile).version;
      } catch {
        // missing or unreadable: reported as a version mismatch below
      }
      if (pluginVersion !== version)
        at(
          pluginFile,
          `version ${pluginVersion} differs from the root's ${version}; run \`npm run version:sync -- ${version}\``,
        );
    }
    for (const name of COPIED_FILES) {
      const copy = join(root, "packages", dir, name);
      let same = false;
      try {
        same = readFileSync(copy, "utf8") === readFileSync(join(root, name), "utf8");
      } catch {
        // missing: reported below
      }
      if (!same) {
        const action =
          name === CHANGELOG
            ? `run \`npm run version:sync -- ${version}\``
            : `copy the root ${name} here`;
        at(copy, `${name} is missing or differs from the root's; ${action}`);
      }
    }
    for (const name of OWN_FILES)
      if (!existsSync(join(root, "packages", dir, name)))
        at(join(root, "packages", dir, name), `${name} is missing; the npm package page shows it`);
  }
  return findings;
}

export function sync(root: string, version: string): void {
  if (!SEMVER.test(version))
    throw new Error(`"${version}" is not a semver version. Action: pass e.g. 0.2.0.`);
  const changelog = readFileSync(join(root, CHANGELOG));
  const pluginFile = join(root, PLUGIN_MANIFEST);
  const plugin = withVersion(pluginFile, readFileSync(pluginFile, "utf8"), version);
  const rootFile = join(root, "package.json");
  write(rootFile, { ...read(rootFile), version });
  for (const dir of packageDirs(root)) {
    const packageDir = join(root, "packages", dir);
    const file = join(packageDir, "package.json");
    const manifest = { ...read(file), version };
    if (dir === PINNED.pkg)
      manifest.dependencies = { ...manifest.dependencies, [PINNED.dependency]: version };
    write(file, manifest);
    writeFileSync(join(packageDir, CHANGELOG), changelog);
  }
  writeFileSync(pluginFile, plugin);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const [version] = process.argv.slice(2);
  if (version === undefined) {
    console.log(`root ${read(join(root, "package.json")).version}`);
    for (const dir of packageDirs(root))
      console.log(`${dir} ${read(join(root, "packages", dir, "package.json")).version}`);
  } else {
    sync(root, version);
    console.log(
      `versions set to ${version} and package changelogs synced. Action: run \`npm install\` so package-lock.json follows, then \`npm run check\`.`,
    );
  }
}
