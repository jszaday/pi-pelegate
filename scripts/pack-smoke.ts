// Packs both workspace packages, installs the tarballs into an empty temp directory and checks what
// a user gets: `pelegate --help` and `--version` run from the installed copy (built `dist/`, no type
// stripping), pelegate's subpaths import, the experimental subpath imports, the test helpers are not
// exported, and the installed pi-pelegate resolves `pelegate` to the same installed copy. It also
// checks that every `bin` and `exports` target of the packed manifest is in the tarball, and
// publishes pelegate to a throwaway loopback registry (`scripts/registry-stub.ts`, never the real
// one) and installs it globally from there, since npm links commands from the manifest it uploaded,
// not from the tarball (#217). It publishes the packed tarball, as a release does, and checks that the
// registry's manifest lists `exports` at `dist/` (#219) and that publishing the directory is refused.
//   node scripts/pack-smoke.ts        (also `npm run pack:smoke`)
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { shortBase, withoutAgentContext } from "./pack-env.ts";
import { missingTargets } from "./pack-rewrite.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Under a short real base, not the default macOS TMPDIR: the hc sockets given to the installed CLI live here.
const work = mkdtempSync(join(shortBase(), "pelegate-pack-smoke-"));
// The caller's pelegate and hc context (set when this runs inside a delegated agent) must not reach the
// installed CLI; the checks below name the variables they need.
const baseEnv = withoutAgentContext(process.env);

function run(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
  input = "",
): string {
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: "utf8",
    // A user's npm config (tokens, registries) must not leak into or change this run.
    env: { ...baseEnv, NPM_CONFIG_USERCONFIG: "/dev/null", ...env },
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

/**
 * Publishes pelegate (and the typebox peer it needs to run) to a loopback stub registry and installs
 * it globally into a temp prefix, as `npm install --global @jszaday/pelegate` does for a user. The npm
 * config is a temp file naming only the stub, so neither a user's registry nor a token is involved.
 */
async function registryInstall(version: string, pelegateTarball: string): Promise<void> {
  const stub = spawn(process.execPath, [join(root, "scripts", "registry-stub.ts")], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      // A test-script bound, not a user setting: the stub listens in well under a second.
      const timer = setTimeout(
        () => reject(new Error("registry stub did not print its listening line within 10 s")),
        10_000,
      );
      stub.once("close", () => clearTimeout(timer));
      stub.stdout.once("data", () => clearTimeout(timer));
      stub.once("error", reject);
      stub.once("exit", (code) =>
        reject(new Error(`registry stub exited ${code} before listening`)),
      );
      stub.stdout.once("data", (chunk: Buffer) => {
        const match = /^listening (http:\/\/127\.0\.0\.1:\d+\/)/.exec(chunk.toString("utf8"));
        if (match) resolve(match[1]!);
        else reject(new Error(`unexpected registry stub output: ${chunk.toString("utf8")}`));
      });
    });
    const npmrc = join(work, "stub.npmrc");
    writeFileSync(
      npmrc,
      `registry=${url}\n@jszaday:registry=${url}\n${url.slice("http:".length)}:_authToken=loopback-stub\n`,
    );
    const env = {
      NPM_CONFIG_USERCONFIG: npmrc,
      NPM_CONFIG_GLOBALCONFIG: "/dev/null",
      npm_config_registry: url,
      npm_config_cache: join(work, "stub-cache"),
    };
    const peer = join(work, "peer");
    mkdirSync(peer);
    run(
      "npm",
      ["pack", join(root, "node_modules", "typebox"), "--pack-destination", peer],
      root,
      env,
    );
    run("npm", ["publish", join(peer, readdirSync(peer)[0]!), "--registry", url], root, env);
    // Publishing the directory would upload the source manifest (exports at src/); the prepublishOnly
    // guard must refuse it, and the packed tarball, whose manifest is the rewritten one, must go through (#219).
    const refused = spawnSync("npm", ["publish", "-w", "@jszaday/pelegate", "--registry", url], {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv, ...env },
    });
    expect(
      refused.status !== 0 && /Refusing to publish the package directory/.test(refused.stderr),
      "publishing the package directory is refused, so the source manifest never reaches the registry",
    );
    run("npm", ["publish", pelegateTarball, "--registry", url], root, env);
    const listed = JSON.parse(
      run(
        "npm",
        ["view", `@jszaday/pelegate@${version}`, "exports", "--json", "--registry", url],
        work,
        env,
      ),
    ) as Record<string, unknown>;
    expect(
      Object.keys(listed).length > 0 && !JSON.stringify(listed).includes("/src/"),
      "the registry's manifest lists exports at dist/, not at the src/ files the tarball does not ship",
    );
    const prefix = join(work, "global");
    run(
      "npm",
      [
        "install",
        "--global",
        "--prefix",
        prefix,
        "--no-audit",
        "--no-fund",
        "@jszaday/pelegate",
        "--registry",
        url,
      ],
      work,
      env,
    );
    const command = join(prefix, "bin", "pelegate");
    expect(existsSync(command), "a global install from a registry links the pelegate command");
    expect(
      run(command, ["--version"], work).trim() === `pelegate ${version}`,
      "the globally installed pelegate command runs",
    );
  } finally {
    stub.kill();
  }
}

try {
  // Not created here: pelegate's prepack must create a missing destination (#232).
  const tarballs = join(work, "tarballs", "not-yet");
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
  const pelegateTarball = join(
    tarballs,
    files.find((f) => f.startsWith("jszaday-pelegate-"))!,
  );
  const packedFiles = run("tar", ["-tzf", pelegateTarball], work)
    .split("\n")
    .filter((line) => line.startsWith("package/"))
    .map((line) => line.slice("package/".length));
  const packedManifest = JSON.parse(
    run("tar", ["-xOzf", pelegateTarball, "package/package.json"], work),
  ) as { bin: Record<string, string>; exports: Record<string, string | Record<string, string>> };
  const missing = missingTargets(packedManifest, packedFiles);
  expect(
    missing.length === 0,
    `every bin and exports target of the packed manifest is in the tarball (missing: ${missing.join(", ") || "none"})`,
  );
  // npm publish uploads the source manifest, so its bin must already be the packed one (#217).
  const sourceBin = (JSON.parse(before) as { bin: Record<string, string> }).bin;
  expect(
    JSON.stringify(sourceBin) === JSON.stringify(packedManifest.bin),
    `the source bin ${JSON.stringify(sourceBin)} is the packed bin ${JSON.stringify(packedManifest.bin)}`,
  );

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
  // These reach the modules the entry imports with `import()` (#149), whose specifiers the build must
  // rewrite too. An empty stdin ends each server at once. No hc and no user state is touched.
  const state = join(work, "state");
  const mailbox = join(state, "mailboxes", "0".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  const isolated = {
    PELEGATE_CLI_SESSION_ID: "smoke",
    PELEGATE_DATA_DIR: state,
    PI_CODING_AGENT_DIR: state,
    HC_SOCKET: join(state, "none.sock"),
    HC_TERMINAL_SOCKET: "",
    HC_TERMINAL_ID: "",
  };
  const child = {
    ...isolated,
    PELEGATE_CHILD: "1",
    PELEGATE_MAILBOX: mailbox,
    PELEGATE_RUN_ID: "11111111-1111-4111-8111-111111111111",
    PELEGATE_OWNER_SESSION_ID: "owner",
    PELEGATE_SCOPE: "owner",
    PELEGATE_LABEL: "worker",
    PELEGATE_DEPTH: "1",
    PELEGATE_DEFINITION: "default",
    PELEGATE_ALLOWED_DEFINITIONS: "",
  };
  run(bin, ["mcp"], install, isolated);
  run(bin, ["mcp"], install, child);
  console.log("ok: pelegate mcp starts from the installed copy, for an owner and for a child");
  run(bin, ["hook", "stop"], install, child, '{"last_assistant_message":"done"}');
  expect(
    readdirSync(join(mailbox, "claude-settled")).length === 1,
    "a child's hook stop records its turn from the installed copy",
  );

  const manifest = JSON.parse(
    readFileSync(join(install, "node_modules", "@jszaday", "pelegate", "package.json"), "utf8"),
  ) as { bin: Record<string, string>; exports: Record<string, unknown> };
  expect(manifest.bin.pelegate === "./bin/pelegate.js", "the installed bin is the launcher");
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
  run("npm", ["install", "--no-audit", "--no-fund", pelegateTarball], alone);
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
  // Real paths on both sides: a symlinked temp root (macOS /tmp -> /private/tmp) shows up in only one.
  expect(
    realpathSync(resolved) ===
      realpathSync(join(install, "node_modules", "@jszaday", "pelegate", "dist", "cli", "main.js")),
    "pi-pelegate resolves @jszaday/pelegate/cli/main to the installed pelegate",
  );
  expect(
    readFileSync(join(piDir, "src", "index.ts"), "utf8").includes('from "@jszaday/pelegate/'),
    "pi-pelegate ships its TypeScript entry and imports pelegate by name",
  );
  await registryInstall(version, pelegateTarball);
  console.log("pack smoke passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
