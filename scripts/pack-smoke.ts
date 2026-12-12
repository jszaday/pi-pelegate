// Packs both workspace packages, installs the tarballs into an empty temp directory and checks what
// a user gets: `pelegate --help` and `--version` run from the installed copy (built `dist/`, no type
// stripping), pelegate's subpaths import, the experimental subpath imports, the test helpers are not
// exported, and the installed pi-pelegate resolves `pelegate` to the same installed copy.
//   node scripts/pack-smoke.ts        (also `npm run pack:smoke`)
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "pelegate-pack-smoke-"));

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    // A user's npm config (tokens, registries) must not leak into or change this run.
    env: { ...process.env, NPM_CONFIG_USERCONFIG: "/dev/null" },
  });
  if (result.status !== 0)
    throw new Error(
      `\`${command} ${args.join(" ")}\` exited ${result.status}:\n${result.stdout}\n${result.stderr}`,
    );
  return result.stdout;
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(`pack smoke failed: ${message}`);
  console.log(`ok: ${message}`);
}

try {
  const tarballs = join(work, "tarballs");
  mkdirSync(tarballs);
  const before = readFileSync(join(root, "packages", "pelegate", "package.json"), "utf8");
  run(
    "npm",
    [
      "pack",
      "-w",
      "@jszaday/pelegate",
      "-w",
      "@jszaday/pi-pelegate",
      "--pack-destination",
      tarballs,
    ],
    root,
  );
  expect(
    readFileSync(join(root, "packages", "pelegate", "package.json"), "utf8") === before,
    "package.json is unchanged after packing",
  );
  const files = readdirSync(tarballs).sort();
  expect(files.length === 2, `two tarballs: ${files.join(", ")}`);

  const install = join(work, "install");
  mkdirSync(install);
  writeFileSync(join(install, "package.json"), '{ "name": "smoke", "private": true }\n');
  // pi packages are peer dependencies the host (pi) supplies; they are not installed here, and typebox is
  // added by hand because only the standalone install below gets it from the peer declaration.
  run(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--legacy-peer-deps",
      "typebox",
      ...files.map((f) => join(tarballs, f)),
    ],
    install,
  );

  for (const pkg of [join("@jszaday", "pelegate"), join("@jszaday", "pi-pelegate")])
    for (const file of ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE"])
      expect(
        existsSync(join(install, "node_modules", pkg, file)),
        `${pkg} ships ${file} (the npm page and pi's changelog notice read them)`,
      );

  const bin = join(install, "node_modules", ".bin", "pelegate");
  const version = (
    JSON.parse(
      readFileSync(join(install, "node_modules", "@jszaday", "pelegate", "package.json"), "utf8"),
    ) as {
      version: string;
    }
  ).version;
  expect(
    run(bin, ["--version"], install).trim() === `pelegate ${version}`,
    `pelegate --version prints ${version}`,
  );
  expect(
    run(bin, ["--help"], install).startsWith("pelegate - message and supervise agents"),
    "pelegate --help runs from the installed copy",
  );

  const manifest = JSON.parse(
    readFileSync(join(install, "node_modules", "@jszaday", "pelegate", "package.json"), "utf8"),
  ) as { bin: Record<string, string>; exports: Record<string, unknown> };
  expect(manifest.bin.pelegate === "./dist/cli/main.js", "the installed bin points at dist");
  expect(
    !JSON.stringify(manifest.exports).includes("/src/") && !("./testing/*" in manifest.exports),
    "the installed exports point at dist and omit the test helpers",
  );

  const probe = `
    const mods = await Promise.all([
      import("@jszaday/pelegate/ports/hc"), import("@jszaday/pelegate/kinds/registry"), import("@jszaday/pelegate/services/launch"),
      import("@jszaday/pelegate/tools/registry"), import("@jszaday/pelegate/definitions/bundled"), import("@jszaday/pelegate/experimental/claude"),
    ]);
    const hidden = await import("@jszaday/pelegate/testing/fake-hc").then(() => "exported", (e) => e.code);
    console.log(JSON.stringify({ n: mods.length, hidden, agents: mods[4].BUNDLED_AGENTS_DIR }));`;
  const probed = JSON.parse(
    run(process.execPath, ["--input-type=module", "-e", probe], install),
  ) as { n: number; hidden: string; agents: string };
  expect(
    probed.n === 6 && probed.hidden === "ERR_PACKAGE_PATH_NOT_EXPORTED",
    "pelegate's published subpaths import and ./testing is not exported",
  );
  expect(
    probed.agents.endsWith(join("pelegate", "dist", "definitions", "agents")),
    "the bundled definitions ship next to the code",
  );

  // `typebox` is supplied by pi, so pelegate declares it as a peer, never a dependency: a physical copy
  // next to pelegate bypasses pi's module mapping and creates a second instance (design.md, 2.1.1).
  const peers = manifest as {
    peerDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  expect(
    peers.peerDependencies?.typebox === "*" && peers.dependencies?.typebox === undefined,
    "typebox is a peer dependency of pelegate, not a dependency",
  );
  // Standalone, npm installs the peer by itself (npm 7+), so `npm install -g @jszaday/pelegate` still works.
  const alone = join(work, "alone");
  mkdirSync(alone);
  writeFileSync(join(alone, "package.json"), '{ "name": "alone", "private": true }\n');
  run(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      join(
        tarballs,
        files.find((f) => f.startsWith("jszaday-pelegate-"))!,
      ),
    ],
    alone,
  );
  expect(
    existsSync(join(alone, "node_modules", "typebox")),
    "a standalone install of pelegate also installs the typebox peer",
  );
  expect(
    run(join(alone, "node_modules", ".bin", "pelegate"), ["--version"], alone).trim() ===
      `pelegate ${version}`,
    "the standalone install runs",
  );
  run(
    process.execPath,
    ["--input-type=module", "-e", 'await import("@jszaday/pelegate/tools/registry")'],
    alone,
  );

  // The installed pi-pelegate depends on pelegate and resolves it, exactly as pi's loader would.
  const piDir = join(install, "node_modules", "@jszaday", "pi-pelegate");
  const fromPi = createRequire(join(piDir, "package.json"));
  const resolved = fromPi.resolve("@jszaday/pelegate/cli/main");
  expect(
    resolved === join(install, "node_modules", "@jszaday", "pelegate", "dist", "cli", "main.js"),
    "pi-pelegate resolves @jszaday/pelegate/cli/main to the installed pelegate",
  );
  expect(
    readFileSync(join(piDir, "src", "index.ts"), "utf8").includes('from "@jszaday/pelegate/'),
    "pi-pelegate ships its TypeScript entry and imports pelegate by name",
  );
  console.log("pack smoke passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
