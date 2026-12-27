// The Claude Code plugin's launcher script must find the CLI through a `pelegate` symlink on PATH
// without GNU `readlink -f` (macOS and BSD have no such option).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const LAUNCHER = fileURLToPath(new URL("../claude-plugin/scripts/pelegate-run", import.meta.url));

test("the launcher follows a pelegate symlink chain on PATH with a readlink that lacks -f", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A plugin copied alone, so the sibling-package lookups find nothing: only PATH can supply the CLI.
  const plugin = join(root, "plugin", "scripts");
  mkdirSync(plugin, { recursive: true });
  const script = join(plugin, "pelegate-run");
  writeFileSync(script, `${LAUNCHER_SOURCE()}`);
  chmodSync(script, 0o755);
  const lib = join(root, "lib", "pelegate", "dist", "cli");
  mkdirSync(lib, { recursive: true });
  writeFileSync(
    join(lib, "main.js"),
    'console.log("cli-entry-ran", process.argv.slice(2).join(","));\n',
  );
  chmodSync(join(lib, "main.js"), 0o755); // `command -v` finds only executables, as for npm's bin links
  const bin = join(root, "bin");
  mkdirSync(bin);
  // bin/pelegate -> ../lib/pelegate/dist/cli/main.js (a relative link, as npm makes), via a second link.
  symlinkSync("../lib/pelegate/dist/cli/main.js", join(bin, "pelegate-real"));
  symlinkSync("pelegate-real", join(bin, "pelegate"));
  // BSD-like readlink: no -f, plain link reading only.
  const fake = join(root, "fakebin");
  mkdirSync(fake);
  const bsd = join(fake, "readlink");
  writeFileSync(
    bsd,
    '#!/bin/sh\n[ "$1" = "-f" ] && { echo "readlink: illegal option -- f" >&2; exit 1; }\nexec /usr/bin/readlink "$@"\n',
  );
  chmodSync(bsd, 0o755);
  const result = spawnSync("/bin/sh", [script, "x", "y"], {
    encoding: "utf8",
    env: {
      PATH: `${fake}:${bin}:/usr/bin:/bin`,
      PELEGATE_NODE: process.execPath,
      HOME: root,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "cli-entry-ran x,y");
});

test("the plugin's turn hooks step aside in a delegated child, which has its own", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "main.js");
  writeFileSync(main, 'console.log("cli-entry-ran");\n');
  const run = (action: string, child: Record<string, string>) => {
    const result = spawnSync("/bin/sh", [LAUNCHER, "hook", action], {
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        PELEGATE_NODE: process.execPath,
        PELEGATE_MAIN: main,
        ...child,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  for (const action of ["prompt", "stop"]) {
    assert.equal(run(action, { PELEGATE_CHILD: "1" }), "", action);
    assert.equal(run(action, {}), "cli-entry-ran", action);
  }
  assert.equal(run("rewake", { PELEGATE_CHILD: "1" }), "cli-entry-ran");
});

test("the plugin's watch says that the turn hooks are registered, and no other command does", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "main.js");
  writeFileSync(
    main,
    'console.log(process.argv.slice(2).join(" "), process.env.PELEGATE_TURN_HOOKS ?? "unset");\n',
  );
  const hooks = JSON.parse(
    readFileSync(new URL("../claude-plugin/hooks/hooks.json", import.meta.url), "utf8"),
  ) as { hooks: Record<string, { hooks: { args: string[] }[] }[]> };
  const seen = Object.values(hooks.hooks)
    .flatMap((groups) => groups.flatMap((group) => group.hooks))
    .map(({ args }) => {
      const result = spawnSync("/bin/sh", [LAUNCHER, ...args], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", PELEGATE_NODE: process.execPath, PELEGATE_MAIN: main },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    });
  assert.deepEqual(seen.sort(), [
    "hook prompt unset",
    "hook rewake 1",
    "hook rewake 1",
    "hook stop unset",
  ]);
});

function LAUNCHER_SOURCE(): string {
  return readFileSync(LAUNCHER, "utf8");
}
