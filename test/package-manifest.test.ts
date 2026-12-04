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
export function missingPaths(manifest: Manifest, root: string): string[] {
  const paths = [...(manifest.extensions ?? []), ...(manifest.skills ?? [])];
  return paths.filter((path) => !existsSync(new URL(path, `file://${root}`)));
}

const pkg = JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as {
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
