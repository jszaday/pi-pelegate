// The `pi` manifest in package.json is what `pi install` reads. Every path it names must exist, or
// pi silently loads nothing from the package.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

interface Manifest {
  extensions?: string[];
  skills?: string[];
}

/** Names the manifest paths that do not exist under `root`. */
/** Names the manifest paths that no positive `files` entry covers (an entry covers itself and anything under it). */
export function unshippedPaths(manifest: Manifest, files: string[]): string[] {
  const shipped = files
    .filter((entry) => !entry.startsWith("!"))
    .map((e) => e.replace(/^\.\//, ""));
  const paths = [...(manifest.extensions ?? []), ...(manifest.skills ?? [])];
  return paths.filter((path) => {
    const rel = path.replace(/^\.\//, "");
    return !shipped.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
  });
}

export function missingPaths(manifest: Manifest, root: string): string[] {
  const paths = [...(manifest.extensions ?? []), ...(manifest.skills ?? [])];
  return paths.filter((path) => !existsSync(new URL(path, `file://${root}`)));
}

const pkg = JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as {
  files?: string[];
  keywords?: string[];
  pi?: Manifest;
};

test("package.json declares a pi manifest with the extension and skills", () => {
  assert.deepEqual(pkg.pi?.extensions, ["./src/index.ts"]);
  assert.deepEqual(pkg.pi?.skills, ["./skills"]);
  assert.ok(pkg.keywords?.includes("pi-package"), 'add "pi-package" to keywords for pi discovery.');
});

test("every path named by the pi manifest exists", () => {
  assert.deepEqual(missingPaths(pkg.pi ?? {}, ROOT), []);
});

test("negative control: a manifest naming a missing path is reported", () => {
  assert.deepEqual(missingPaths({ extensions: ["./src/nope.ts"], skills: ["./skills"] }, ROOT), [
    "./src/nope.ts",
  ]);
});

test("the files list ships every manifest path and NOTICE, and excludes tests", () => {
  const files = pkg.files ?? [];
  assert.deepEqual(unshippedPaths(pkg.pi ?? {}, files), []);
  assert.ok(files.includes("NOTICE"), "NOTICE must ship: Apache-2.0 section 4(d).");
  assert.ok(files.includes("!src/**/*.test.ts"), "tests must not ship in the package.");
  assert.ok(!files.some((entry) => entry.endsWith(".test.ts") && !entry.startsWith("!")));
});

test("negative control: a files list missing a manifest path is reported", () => {
  assert.deepEqual(
    unshippedPaths({ extensions: ["./src/index.ts"], skills: ["./skills"] }, ["src"]),
    ["./skills"],
  );
});
