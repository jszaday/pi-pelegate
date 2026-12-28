import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import {
  approvalToolsFromEnv,
  APPROVAL_TOOLS_ENV as READER_ENV,
  EXTRA_TOOLS_ENV as EXTRA_READER_ENV,
  extraToolsFromEnv,
} from "../adapters/env-reader.ts";
import { HOST_ID_ENV, resolveHostIdentity } from "../adapters/host-identity.ts";
import { CLAUDE_CHILD_DELEGATION, CLAUDE_CHILD_PREAMBLE } from "../core/claude-launch.ts";
import { hasLaunchMarker, launchModel, PI_LAUNCH_MARKER } from "../core/launch-args.ts";
import {
  buildLaunch,
  childEnv,
  claudeProviderProblem,
  contractEnv,
  APPROVAL_TOOLS_ENV,
  ENV_PROGRAM,
  EXTRA_TOOLS_ENV,
  matchesEnvPattern,
  type LaunchContract,
  type LaunchInput,
} from "./launch.ts";

const contract: LaunchContract = {
  mailbox: "/data/pelegate/mailboxes/abc",
  runId: "00000000-0000-4000-8000-000000000001",
  ownerSessionId: "owner-session",
  scopeId: "scope-session",
  label: "worker",
  depth: 2,
  definition: "scout",
  allowedDefinitions: ["scout", "writer"],
};

function input(
  patch: Partial<LaunchInput> = {},
  launch: Record<string, unknown> = {},
): LaunchInput {
  return {
    settings: settingsWith({ launch }),
    piPath: "/opt/pi/bin/pi",
    extensionPath: "/opt/pelegate/src/index.ts",
    session: { mode: "fresh", sessionId: "child-session" },
    definitionArgs: [],
    cwd: "/work/project",
    projectTrusted: true,
    contract,
    agentDir: "/agent",
    dataRoot: "/agent/pelegate",
    ownerEnv: {},
    outliveParent: true,
    ...patch,
  };
}

test("fresh launch argv follows design 4.3 in order, with clean env off", () => {
  const { params } = buildLaunch(
    input(
      { definitionArgs: ["--thinking", "high"], ownerModel: "anthropic/opus" },
      { cleanEnv: false, extraArgs: ["--verbose"] },
    ),
  );
  assert.deepEqual(params.argv, [
    "/opt/pi/bin/pi",
    "--extension",
    "/opt/pelegate/src/index.ts",
    "--session-id",
    "child-session",
    "--name",
    "worker",
    "--approve",
    "--model",
    "anthropic/opus",
    "--thinking",
    "high",
    "--verbose",
    "--",
    PI_LAUNCH_MARKER,
  ]);
});

test("#367: a pi launch ends with the launch marker once, after --, and argv carries no request text", () => {
  for (const session of [
    { mode: "fresh", sessionId: "child-session" },
    { mode: "resume", file: "/agent/sessions/x/1_abc.jsonl" },
  ] as const)
    for (const cleanEnv of [false, true]) {
      const argv = buildLaunch(input({ session }, { cleanEnv })).params.argv;
      assert.deepEqual(argv.slice(-2), ["--", PI_LAUNCH_MARKER], `${session.mode} ${cleanEnv}`);
      assert.equal(argv.filter((a) => a === PI_LAUNCH_MARKER).length, 1);
      assert.equal(argv.filter((a) => a === "--").length, 1);
      assert.ok(hasLaunchMarker(argv));
    }
  // The builder has no request input at all: argv is the same whatever the mailbox holds.
  assert.ok(!PI_LAUNCH_MARKER.startsWith("-") && !PI_LAUNCH_MARKER.startsWith("@"));
});

test("#367: extra args that already end options keep one --, and a positional prompt there stays first", () => {
  const argv = buildLaunch(
    input({}, { cleanEnv: false, extraArgs: ["--verbose", "--", "a prompt"] }),
  ).params.argv;
  assert.deepEqual(argv.slice(-4), ["--verbose", "--", "a prompt", PI_LAUNCH_MARKER]);
  assert.equal(argv.filter((a) => a === "--").length, 1);
  // A trailing flag pi does not know cannot take the marker as its value: -- comes between.
  const flag = buildLaunch(input({}, { cleanEnv: false, extraArgs: ["--unknown-flag"] })).params
    .argv;
  assert.deepEqual(flag.slice(-3), ["--unknown-flag", "--", PI_LAUNCH_MARKER]);
  const model = buildLaunch(input({ ownerModel: "a/b" }, { cleanEnv: false })).params.argv;
  assert.equal(launchModel(model), "a/b", "the child's model check reads the same argv");
});

test("resume launches with --session <file> and never --session-id (F6)", () => {
  const { params } = buildLaunch(
    input(
      { session: { mode: "resume", file: "/agent/sessions/x/1_abc.jsonl" } },
      { cleanEnv: false },
    ),
  );
  assert.ok(params.argv.includes("--session"));
  assert.equal(params.argv[params.argv.indexOf("--session") + 1], "/agent/sessions/x/1_abc.jsonl");
  assert.ok(!params.argv.includes("--session-id"));
});

test("--approve follows launch.approveProject", () => {
  const off = buildLaunch(input({}, { cleanEnv: false, approveProject: false })).params.argv;
  assert.ok(!off.includes("--approve"));
});

test("a pi child of an owner that does not trust the project starts without it, and never asks", () => {
  for (const approveProject of [true, false]) {
    const { argv } = buildLaunch(
      input({ projectTrusted: false }, { cleanEnv: false, approveProject }),
    ).params;
    assert.ok(argv.includes("--no-approve"), `approveProject ${approveProject}`);
    assert.ok(!argv.includes("--approve"));
  }
  // Control: a trusted project with approveProject off leaves the question to pi, as before.
  const asks = buildLaunch(input({}, { cleanEnv: false, approveProject: false })).params.argv;
  assert.ok(!asks.includes("--no-approve") && !asks.includes("--approve"));
});

test("a Claude child is told whether its owner trusts the project, and only by that owner", () => {
  for (const [projectTrusted, value] of [
    [true, "1"],
    [false, "0"],
  ] as const) {
    const { params } = buildLaunch(
      input({
        harness: "claude",
        projectTrusted,
        claudeRuntime: { nodePath: "/opt/node", mainPath: "/opt/main.ts" },
        claudePlugins: {},
        // Whatever the owner's own environment says, and even with everything passed through.
        ownerEnv: { PELEGATE_PROJECT_TRUSTED: "1" },
      }),
    );
    assert.equal(params.env.PELEGATE_PROJECT_TRUSTED, value);
    const config = JSON.parse(params.argv[params.argv.indexOf("--mcp-config") + 1]!);
    const { args } = config.mcpServers.pelegate;
    assert.ok(args.includes(`PELEGATE_PROJECT_TRUSTED=${value}`));
    // What the hooks decide delivery by is pinned too.
    assert.ok(args.includes("PELEGATE_CHILD_TURN_HOOKS=1"), args.join(" "));
    const backstop = settingsWith().mailbox.watchFallbackPollMaxMs;
    assert.ok(args.includes(`PELEGATE_WATCH_BACKSTOP_MS=${backstop}`), args.join(" "));
    assert.match(params.argv[2]!, /PELEGATE_PROJECT_TRUSTED=\$\{PELEGATE_PROJECT_TRUSTED\}/);
    assert.ok(!params.argv.includes("--approve") && !params.argv.includes("--no-approve"));
  }
});

test("CLAUDE_CONFIG_DIR reaches a pi child and the Claude children below it, alone", () => {
  const launch = { envPassthrough: [] };
  const ownerEnv = {
    CLAUDE_CONFIG_DIR: "/home/o/.claude-work",
    CLAUDE_CODE_OAUTH_TOKEN: "token",
    ANTHROPIC_AUTH_TOKEN: "token",
  };
  const pi = buildLaunch(input({ ownerEnv }, launch)).params;
  assert.equal(pi.env.CLAUDE_CONFIG_DIR, "/home/o/.claude-work");
  assert.match(pi.argv[2]!, /CLAUDE_CONFIG_DIR=\$\{CLAUDE_CONFIG_DIR\}/);
  assert.ok(!("CLAUDE_CODE_OAUTH_TOKEN" in pi.env) && !("ANTHROPIC_AUTH_TOKEN" in pi.env));
  // The level below: what the pi child has is what its own Claude child is started with.
  const below = childEnv(input({ harness: "claude", ownerEnv: pi.env }, launch)).env;
  assert.equal(below.CLAUDE_CONFIG_DIR, "/home/o/.claude-work");
  // Control: an owner on the default profile sets nothing.
  assert.ok(!("CLAUDE_CONFIG_DIR" in buildLaunch(input({ ownerEnv: {} }, launch)).params.env));
});

const GATEWAY = {
  ANTHROPIC_BASE_URL: "https://gateway.example",
  ANTHROPIC_AUTH_TOKEN: "secret-token",
  ANTHROPIC_API_KEY: "",
  ANTHROPIC_CUSTOM_HEADERS: "x-key: secret-header",
  ANTHROPIC_MODEL: "gateway-model",
  CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth",
};

const providerOf = (env: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) => /^(ANTHROPIC_|CLAUDE_CODE_OAUTH)/.test(name)),
  );

const claudeBelow = (ownerEnv: Record<string, string>, launch: Record<string, unknown> = {}) =>
  buildLaunch(
    input(
      {
        harness: "claude",
        claudeRuntime: { nodePath: "/opt/node", mainPath: "/opt/main.ts" },
        claudePlugins: {},
        ownerEnv,
      },
      launch,
    ),
  ).params;

test("a Claude child below a pi child has the whole provider set of the top session", () => {
  // With launch.cleanEnv off, hc adds what its core holds to every child, here another set-up.
  const coreEnv = {
    ANTHROPIC_BASE_URL: "https://core.example",
    ANTHROPIC_AUTH_TOKEN: "core-token",
  };
  for (const cleanEnv of [true, false]) {
    const launch = { cleanEnv };
    const inTerminal = (env: Record<string, string>) => (cleanEnv ? env : { ...coreEnv, ...env });
    const pi = buildLaunch(input({ ownerEnv: GATEWAY }, launch)).params;
    // pi would send a gateway's token to Anthropic as its own, and a base URL alone would make a
    // Claude Code run from its shell send the login to the gateway.
    for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"])
      assert.equal(pi.env[name], undefined, name);
    // What pi could read before, it still reads.
    assert.equal(pi.env.ANTHROPIC_API_KEY, "");
    const claude = claudeBelow(inTerminal(pi.env), launch);
    assert.deepEqual(providerOf(inTerminal(claude.env)), GATEWAY);
    assert.deepEqual(
      Object.keys(claude.env).filter((name) => name.startsWith("PELEGATE_CARRY_")),
      [],
    );
    // Neither level puts a value on a command line, the pinned hooks' included.
    for (const argv of [pi.argv, claude.argv])
      assert.doesNotMatch(argv.join(" "), /secret|gateway\.example/);
  }
});

test("the provider set survives pi children in a row, and a narrowed launch.envPassthrough", () => {
  for (const envPassthrough of [[], ["*_BASE_URL"], ["ANTHROPIC_BASE_URL", "*_API_KEY"]]) {
    const launch = { envPassthrough };
    const first = childEnv(input({ ownerEnv: GATEWAY }, launch)).env;
    const second = childEnv(input({ ownerEnv: first }, launch)).env;
    assert.equal(second.ANTHROPIC_BASE_URL, undefined);
    assert.deepEqual(providerOf(claudeBelow(second, launch).env), GATEWAY, String(envPassthrough));
  }
});

test("a pi child whose launch.envPassthrough takes the whole set has it under its own names", () => {
  const launch = { envPassthrough: ["ANTHROPIC_*", "CLAUDE_CODE_OAUTH_TOKEN"] };
  const pi = childEnv(input({ ownerEnv: GATEWAY }, launch)).env;
  assert.deepEqual(providerOf(pi), GATEWAY);
  assert.ok(!Object.keys(pi).some((name) => name.startsWith("PELEGATE_CARRY_")));
  assert.deepEqual(providerOf(claudeBelow(pi, launch).env), GATEWAY);
});

test("a pi child that lacks only settings keeps the address it has a key for", () => {
  // An extension that reads ANTHROPIC_BASE_URL must not start sending the key somewhere else.
  const ownerEnv = {
    ANTHROPIC_BASE_URL: "https://gateway.example",
    ANTHROPIC_API_KEY: "k",
    ANTHROPIC_MODEL: "m",
    ANTHROPIC_AUTH_TOKEN: "",
  };
  const pi = childEnv(input({ ownerEnv })).env;
  assert.equal(pi.ANTHROPIC_BASE_URL, ownerEnv.ANTHROPIC_BASE_URL);
  assert.equal(pi.ANTHROPIC_API_KEY, "k");
  assert.deepEqual(providerOf(claudeBelow(pi).env), ownerEnv);
});

test("a pi child that lacks a credential has no address, whatever key it has", () => {
  // `claude` in its shell may not use a key before it is approved, and would send the login.
  for (const name of [
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ]) {
    const ownerEnv = {
      ANTHROPIC_BASE_URL: "https://gateway.example",
      ANTHROPIC_API_KEY: "k",
      [name]: "held",
    };
    const pi = childEnv(input({ ownerEnv })).env;
    assert.equal(pi.ANTHROPIC_BASE_URL, undefined, name);
    assert.equal(pi.ANTHROPIC_API_KEY, "k", name);
    assert.deepEqual(providerOf(claudeBelow(pi).env), ownerEnv, name);
  }
});

test("a base URL the user set without a token stays so at every level", () => {
  const ownerEnv = { ANTHROPIC_BASE_URL: "https://gateway.example" };
  const pi = childEnv(input({ ownerEnv })).env;
  assert.equal(pi.ANTHROPIC_BASE_URL, ownerEnv.ANTHROPIC_BASE_URL);
  assert.deepEqual(providerOf(claudeBelow(pi).env), ownerEnv);
  assert.equal(claudeProviderProblem(pi), undefined);
});

test("a set put aside is taken back only in a child", () => {
  const env = childEnv(
    claudeInput({ ownerEnv: { PELEGATE_CARRY_ANTHROPIC_BASE_URL: "https://stale.example" } }),
  ).env;
  assert.deepEqual(providerOf(env), {});
});

test("an earlier version's child with a base URL and no token starts no Claude Code child", () => {
  const old = { PELEGATE_CHILD: "1", ANTHROPIC_BASE_URL: "https://gateway.example" };
  const problem = claudeProviderProblem(old);
  assert.match(problem!.message, /ANTHROPIC_BASE_URL but no ANTHROPIC_AUTH_TOKEN/);
  assert.match(problem!.action, /Restart the top-level session/);
  // Controls: the token is there, there is no base URL, or this is the user's own session.
  assert.equal(claudeProviderProblem({ ...old, ANTHROPIC_AUTH_TOKEN: "t" }), undefined);
  assert.equal(claudeProviderProblem({ PELEGATE_CHILD: "1" }), undefined);
  assert.equal(claudeProviderProblem({ ANTHROPIC_BASE_URL: "https://x.example" }), undefined);
});

test("a pi grandchild of an earlier version's child starts no Claude Code child either", () => {
  const old = { PELEGATE_CHILD: "1", ANTHROPIC_BASE_URL: "https://gateway.example" };
  // The second case puts the address aside, where the check has to find it.
  for (const [ownerEnv, launch] of [
    [old, {}],
    [{ ...old, ANTHROPIC_API_KEY: "" }, { envPassthrough: ["*_BASE_URL"] }],
  ] as const) {
    const pi = childEnv(input({ ownerEnv }, launch)).env;
    assert.ok(claudeProviderProblem(pi), JSON.stringify(launch));
    assert.ok(claudeProviderProblem(childEnv(input({ ownerEnv: pi }, launch)).env));
  }
  // Control: the same below a top session is the user's own set-up.
  const top = childEnv(input({ ownerEnv: { ANTHROPIC_BASE_URL: old.ANTHROPIC_BASE_URL } })).env;
  assert.equal(claudeProviderProblem(childEnv(input({ ownerEnv: top })).env), undefined);
});

test("the owner model is added only when the plan did not choose one (D1)", () => {
  const withPlan = buildLaunch(
    input(
      { definitionArgs: ["--model", "x/definition"], ownerModel: "anthropic/opus" },
      { cleanEnv: false },
    ),
  ).params.argv;
  assert.equal(withPlan.filter((a) => a === "--model").length, 1);
  assert.ok(withPlan.includes("x/definition"));
  assert.ok(!withPlan.includes("anthropic/opus"));
  const none = buildLaunch(input({}, { cleanEnv: false })).params.argv;
  assert.ok(!none.includes("--model"));
});

test("cwd, labels, parent, outlive_parent and no_notify are always set", () => {
  const { params } = buildLaunch(input({ parentTerminalId: "t7", outliveParent: false }));
  assert.equal(params.cwd, "/work/project");
  assert.deepEqual(params.labels, {
    "pelegate.run": contract.runId,
    "pelegate.owner": "owner-session",
    "pelegate.scope": "scope-session",
    "pelegate.label": "worker",
  });
  assert.equal(params.parent, "t7");
  assert.equal(params.outlive_parent, false);
  assert.equal(params.no_notify, true);
  // An owner outside hc has no parent.
  assert.equal("parent" in buildLaunch(input()).params, false);
});

test("env carries the contract, the pi variables and the allowlisted owner variables", () => {
  const { env, warnings } = childEnv(
    input(
      {
        ownerEnv: {
          PATH: "/bin",
          ANTHROPIC_API_KEY: "k",
          LC_ALL: "C",
          PI_THEME: "dark",
          UNLISTED: "x",
          PELEGATE_LABEL: "owners-own",
          PELEGATE_TEST: "1",
          HC_TERMINAL_ID: "t1",
          "BAD-NAME": "x",
        },
      },
      { envPassthrough: ["PATH", "*_API_KEY", "LC_*", "PI_*", "BAD-*", "PELEGATE_*", "HC_*"] },
    ),
  );
  assert.equal(env.PATH, "/bin");
  assert.equal(env.ANTHROPIC_API_KEY, "k");
  assert.equal(env.LC_ALL, "C");
  assert.equal(env.PI_THEME, "dark");
  assert.equal(env.UNLISTED, undefined);
  assert.equal(env.PI_CODING_AGENT_DIR, "/agent");
  assert.equal(env.PI_PROGRAM_STATUS, "1");
  assert.equal(env.PI_SUBAGENT_CHILD, "1");
  assert.equal(env.PELEGATE_DATA_DIR, "/agent/pelegate");
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(env).filter(([k]) => k.startsWith("PELEGATE_") && k !== "PELEGATE_DATA_DIR"),
    ),
    { ...contractEnv(contract), PELEGATE_OWNER_CARRIES_PROVIDER: "1" },
  );
  assert.equal(env.PELEGATE_CHILD, "1");
  assert.equal(env.PELEGATE_DEPTH, "2");
  assert.equal(env.PELEGATE_ALLOWED_DEFINITIONS, "scout,writer");
  // The owner's own PELEGATE_*, HC_* and invalid names never reach the child.
  assert.equal(env.PELEGATE_TEST, undefined);
  assert.equal(env.HC_TERMINAL_ID, undefined);
  assert.equal(env["BAD-NAME"], undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /BAD-NAME.*launch\.envPassthrough/);
});

test("#58: a pi child stops unadopted pi-bg leftovers unless the user set PI_BG_LEFTOVERS", () => {
  assert.equal(childEnv(input()).env.PI_BG_LEFTOVERS, "stop");
  // An empty value is unset to pi-bg, so it is unset here.
  assert.equal(childEnv(input({ ownerEnv: { PI_BG_LEFTOVERS: "" } })).env.PI_BG_LEFTOVERS, "stop");
  // The user's value is kept, also when launch.envPassthrough would not forward it. An invalid one
  // is passed on for pi-bg to warn about.
  for (const value of ["report", "stop", "nonsense"])
    for (const envPassthrough of [["PATH"], ["PI_*"]]) {
      const user = input({ ownerEnv: { PI_BG_LEFTOVERS: value } }, { envPassthrough });
      assert.equal(childEnv(user).env.PI_BG_LEFTOVERS, value);
    }
  // cleanEnv names the variable, so env -i does not drop it; a resumed child gets it too.
  for (const session of [
    { mode: "fresh", sessionId: "child-session" },
    { mode: "resume", file: "/agent/sessions/x/1_abc.jsonl" },
  ] as const) {
    const { params } = buildLaunch(input({ session }));
    assert.equal(params.env.PI_BG_LEFTOVERS, "stop", session.mode);
    assert.match(params.argv[2]!, / PI_BG_LEFTOVERS=\$\{PI_BG_LEFTOVERS\}( |$)/);
  }
});

test("#58: a grandchild inherits the policy its parent was launched with", () => {
  for (const [ownerEnv, expected] of [
    [{}, "stop"],
    [{ PI_BG_LEFTOVERS: "report" }, "report"],
  ] as const) {
    const child = childEnv(input({ ownerEnv })).env;
    assert.equal(childEnv(input({ ownerEnv: child })).env.PI_BG_LEFTOVERS, expected);
  }
});

test("#58: a Claude child gets no default, and carries the user's value to its own children", () => {
  const claude = (ownerEnv: Record<string, string>) =>
    childEnv(input({ harness: "claude", ownerEnv }, { envPassthrough: ["PATH"] })).env;
  assert.equal(claude({}).PI_BG_LEFTOVERS, undefined);
  assert.equal(claude({ PI_BG_LEFTOVERS: "" }).PI_BG_LEFTOVERS, undefined);
  const carried = claude({ PI_BG_LEFTOVERS: "report" });
  assert.equal(carried.PI_BG_LEFTOVERS, "report");
  assert.equal(childEnv(input({ ownerEnv: carried })).env.PI_BG_LEFTOVERS, "report");
});

test("cleanEnv wraps argv in env -i and keeps secret values out of argv (R2)", () => {
  const secret = "sk-very-secret-value";
  const { params } = buildLaunch(input({ ownerEnv: { OPENAI_API_KEY: secret } }));
  assert.equal(params.argv[0], ENV_PROGRAM);
  assert.equal(params.argv[1], "-S");
  assert.match(params.argv[2]!, /^-i /);
  assert.match(params.argv[2]!, /OPENAI_API_KEY=\$\{OPENAI_API_KEY\}/);
  assert.match(params.argv[2]!, /HC_TERMINAL_ID=\$\{HC_TERMINAL_ID\}/);
  assert.equal(params.argv[3], "/opt/pi/bin/pi");
  assert.ok(!params.argv.join(" ").includes(secret), "values must travel in env, not argv");
  assert.equal(params.env.OPENAI_API_KEY, secret);
  // Negative control: with cleanEnv off the wrapper is gone.
  const plain = buildLaunch(input({ ownerEnv: { OPENAI_API_KEY: secret } }, { cleanEnv: false }));
  assert.equal(plain.params.argv[0], "/opt/pi/bin/pi");
});

test("R2 for real: a sentinel in the core's env never reaches the child; hc's terminal variables do", () => {
  const { params } = buildLaunch(
    input(
      { piPath: "/usr/bin/env", ownerEnv: { PATH: "/usr/bin:/bin", API_KEY_X: "kept" } },
      {
        envPassthrough: ["PATH"],
      },
    ),
  );
  const programAt = params.argv.indexOf("/usr/bin/env", 1);
  assert.ok(programAt > 0);
  // The core's environment: hc's own terminal variables, the call's `env`, and a sentinel.
  const coreEnv = {
    PATH: "/usr/bin:/bin",
    SENTINEL_FROM_CORE: "leak",
    HC_TERMINAL_ID: "t9",
    HC_TERMINAL_SOCKET: "/run/hc.sock",
    TERM: "xterm-256color",
    ...params.env,
  };
  const run = spawnSync(params.argv[0]!, params.argv.slice(1, programAt + 1), {
    env: coreEnv,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const seen = Object.fromEntries(
    run.stdout
      .trim()
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  assert.equal(seen.SENTINEL_FROM_CORE, undefined, "the core's variable leaked into the child");
  assert.equal(seen.HC_TERMINAL_ID, "t9");
  assert.equal(seen.HC_TERMINAL_SOCKET, "/run/hc.sock");
  assert.equal(seen.TERM, "xterm-256color");
  assert.equal(seen.PELEGATE_CHILD, "1");
  assert.equal(seen.PELEGATE_LABEL, "worker");
  assert.equal(seen.PI_PROGRAM_STATUS, "1");
  // Negative control: without the wrapper the sentinel does reach the child.
  const plain = buildLaunch(input({ piPath: "/usr/bin/env" }, { cleanEnv: false }));
  const direct = spawnSync("/usr/bin/env", [], {
    env: { SENTINEL_FROM_CORE: "leak", ...plain.params.env },
    encoding: "utf8",
  });
  assert.match(direct.stdout, /SENTINEL_FROM_CORE=leak/);
});

test("matchesEnvPattern: * is the only wildcard and everything else is literal", () => {
  assert.equal(matchesEnvPattern("LC_*", "LC_ALL"), true);
  assert.equal(matchesEnvPattern("*_API_KEY", "OPENAI_API_KEY"), true);
  assert.equal(matchesEnvPattern("PATH", "PATH"), true);
  assert.equal(matchesEnvPattern("PATH", "XPATH"), false);
  assert.equal(matchesEnvPattern("A.B", "AXB"), false);
  assert.equal(matchesEnvPattern("LC_*", "XLC_ALL"), false);
});

test("kept terminal variables hc may not set are passed only when the owner has them", () => {
  const without = buildLaunch(input({ ownerEnv: {} })).params.argv[2]!;
  assert.match(without, /HC_TERMINAL_ID=/);
  assert.match(without, /TERM=\$\{TERM\}/);
  assert.doesNotMatch(without, /HC_SESSION|HC_SCOPE|TERM_PROGRAM/);
  const withOwner = buildLaunch(input({ ownerEnv: { HC_SESSION: "s", TERM_PROGRAM: "x" } })).params
    .argv[2]!;
  assert.match(withOwner, /HC_SESSION=\$\{HC_SESSION\}/);
  assert.match(withOwner, /TERM_PROGRAM=\$\{TERM_PROGRAM\}/);
});

test("hostile values reach the child byte-exact, with no extra variable or argument", () => {
  const hostile: Record<string, string> = {
    SPACES: "a b  c",
    QUOTES: `it's "quoted"`,
    DOLLAR: "$HOME ${PATH} $(id) `id`",
    HASH: "# not a comment",
    SLASHES: "back\\slash\\n and \\\\",
    NEWLINE: "line1\nline2\r\nline3",
    EMPTYISH: "",
  };
  const { params } = buildLaunch(
    input(
      { piPath: "/usr/bin/env", ownerEnv: { PATH: "/usr/bin:/bin", ...hostile } },
      { envPassthrough: ["PATH", ...Object.keys(hostile)] },
    ),
  );
  const programAt = params.argv.indexOf("/usr/bin/env", 1);
  const run = spawnSync(params.argv[0]!, [...params.argv.slice(1, programAt + 1), "-0"], {
    env: {
      PATH: "/usr/bin:/bin",
      HC_TERMINAL_ID: "t9",
      HC_TERMINAL_SOCKET: "/s",
      TERM: "dumb",
      SENT: "x",
      ...params.env,
    },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const seen = new Map(
    run.stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
  );
  for (const [name, value] of Object.entries(hostile)) assert.equal(seen.get(name), value, name);
  const expected = new Set([
    "PATH",
    ...Object.keys(hostile),
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "TERM",
    ...Object.keys(contractEnv(contract)),
    "PELEGATE_DATA_DIR",
    "PELEGATE_OWNER_CARRIES_PROVIDER",
    "PI_BG_LEFTOVERS",
    "PI_CODING_AGENT_DIR",
    "PI_PROGRAM_STATUS",
    "PI_SUBAGENT_CHILD",
  ]);
  assert.deepEqual([...seen.keys()].sort(), [...expected].sort());
  assert.equal(seen.get("HC_SESSION"), undefined);
});

// ---- the Claude Code variant (design section 4.3) ----------------------------------------------

const claudePaths = {
  nodePath: "/opt/node/bin/node",
  mainPath: "/opt/pelegate/src/cli/main.ts",
};
const claudeInput = (patch: Partial<LaunchInput> = {}, launch: Record<string, unknown> = {}) =>
  input(
    {
      piPath: "/opt/claude/bin/claude",
      harness: "claude",
      claudeRuntime: claudePaths,
      claudePlugins: {},
      ...patch,
    },
    launch,
  );

test("#367: a claude launch carries no pi launch marker", () => {
  const argv = buildLaunch(claudeInput({}, { cleanEnv: false })).params.argv;
  assert.ok(!hasLaunchMarker(argv));
  assert.ok(!argv.includes("--"));
});

test("a claude launch builds the frozen argv, with inline JSON that parses back to the contract", () => {
  const { params } = buildLaunch(
    claudeInput(
      { definitionArgs: ["--model", "opus"], ownerModel: "ignored/model" },
      { cleanEnv: false, extraArgs: ["--verbose"] },
    ),
  );
  const a = params.argv;
  assert.equal(a[0], "/opt/claude/bin/claude");
  assert.deepEqual(a.slice(1, 5), ["--session-id", "child-session", "--name", "worker"]);
  assert.equal(a[5], "--settings");
  const node = `'${claudePaths.nodePath}'`;
  // The child's variables again, where a project's Claude Code settings cannot change them.
  const pins = Object.entries({
    ...contractEnv(contract),
    PELEGATE_DATA_DIR: "/agent/pelegate",
    PI_CODING_AGENT_DIR: "/agent",
    PELEGATE_PROJECT_TRUSTED: "1",
    PELEGATE_CHILD_TURN_HOOKS: "1",
    PELEGATE_WATCH_BACKSTOP_MS: String(settingsWith().mailbox.watchFallbackPollMaxMs),
  }).flatMap(([name, value]) => ["--pin", `${name}=${value}`]);
  const main = [claudePaths.mainPath, ...pins].map((part) => `'${part}'`).join(" ");
  const rewake = {
    type: "command",
    command: `${node} ${main} hook rewake`,
    asyncRewake: true,
    timeout: 3600,
  };
  assert.deepEqual(JSON.parse(a[6]!), {
    enabledPlugins: {},
    syncClaudeAiPlugins: false,
    hooks: {
      SessionStart: [{ hooks: [rewake] }],
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `${node} ${main} hook prompt`,
              timeout: 30,
            },
            rewake,
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: `${node} ${main} hook stop`,
              timeout: 30,
            },
            rewake,
          ],
        },
      ],
    },
  });
  assert.equal(a[7], "--mcp-config");
  assert.deepEqual(JSON.parse(a[8]!), {
    mcpServers: {
      pelegate: {
        command: claudePaths.nodePath,
        args: [claudePaths.mainPath, ...pins, "mcp"],
        alwaysLoad: true,
      },
    },
  });
  assert.deepEqual(a.slice(9), [
    "--strict-mcp-config",
    "--allowedTools",
    "mcp__pelegate__*",
    "--model",
    "opus",
    "--append-system-prompt",
    // The contract of this launch allows definitions, so the child is told it can start them.
    `${CLAUDE_CHILD_PREAMBLE} ${CLAUDE_CHILD_DELEGATION}`,
    "--verbose",
  ]);
  for (const pi of ["--extension", "--approve", "--thinking", "--skill"])
    assert.ok(!a.includes(pi));
});

test("a claude launch with no allowed definitions does not tell the child it can delegate", () => {
  const { params } = buildLaunch(
    claudeInput({ contract: { ...contract, allowedDefinitions: [] } }, { cleanEnv: false }),
  );
  assert.equal(
    params.argv[params.argv.indexOf("--append-system-prompt") + 1],
    CLAUDE_CHILD_PREAMBLE,
  );
});

test("a claude launch adds the owner model when the plan chose none, and quotes paths for sh", () => {
  const { params } = buildLaunch(
    claudeInput(
      {
        ownerModel: "anthropic/opus",
        claudeRuntime: { nodePath: "/o'dd dir/node", mainPath: "/a b/main.ts" },
      },
      { cleanEnv: false },
    ),
  );
  assert.equal(params.argv[params.argv.indexOf("--model") + 1], "anthropic/opus");
  const settings = JSON.parse(params.argv[params.argv.indexOf("--settings") + 1]!) as {
    hooks: { SessionStart: { hooks: { command: string }[] }[] };
  };
  const command = settings.hooks.SessionStart[0]!.hooks[0]!.command;
  assert.ok(command.startsWith(`'/o'\\''dd dir/node' '/a b/main.ts' '--pin' 'PELEGATE_CHILD=1' `));
  assert.ok(command.endsWith(" hook rewake"));
});

test("a claude launch keeps PATH, HOME and Anthropic credentials but not the pi variables", () => {
  const ownerEnv = {
    PATH: "/usr/bin",
    HOME: "/home/u",
    ANTHROPIC_AUTH_TOKEN: "t",
    CLAUDE_CODE_OAUTH_TOKEN: "o",
    OTHER: "x",
  };
  const narrow = { envPassthrough: ["LANG"] };
  const claude = childEnv(claudeInput({ ownerEnv }, narrow)).env;
  assert.equal(claude.PATH, "/usr/bin");
  assert.equal(claude.HOME, "/home/u");
  assert.equal(claude.ANTHROPIC_AUTH_TOKEN, "t");
  assert.equal(claude.CLAUDE_CODE_OAUTH_TOKEN, "o");
  assert.equal(claude.OTHER, undefined);
  assert.equal(claude.PI_SUBAGENT_CHILD, undefined);
  assert.equal(claude.PI_CODING_AGENT_DIR, undefined);
  assert.deepEqual(
    Object.keys(claude).filter((name) => name.startsWith("PI_")),
    [],
    "launch sets no PI_* variable for a Claude child",
  );
  assert.equal(claude.PELEGATE_CHILD, "1");
  // In the environment, for whichever registration runs its hooks.
  assert.equal(claude.PELEGATE_CHILD_TURN_HOOKS, "1");
  assert.equal(
    claude.PELEGATE_WATCH_BACKSTOP_MS,
    String(settingsWith().mailbox.watchFallbackPollMaxMs),
  );
  // Both harnesses learn the state root, so owner and child agree on it.
  assert.equal(claude.PELEGATE_DATA_DIR, "/agent/pelegate");
  // Negative control: a pi child with the same narrow allowlist does not get them.
  const pi = childEnv(input({ ownerEnv }, narrow)).env;
  assert.equal(pi.HOME, undefined);
  assert.equal(pi.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(pi.PI_SUBAGENT_CHILD, "1");
  assert.equal(pi.PI_PROGRAM_STATUS, "1");
  assert.equal(pi.PI_CODING_AGENT_DIR, "/agent");
  assert.equal(pi.PELEGATE_CHILD_TURN_HOOKS, undefined);
  assert.equal(pi.PELEGATE_WATCH_BACKSTOP_MS, undefined);
  assert.equal(pi.PELEGATE_DATA_DIR, "/agent/pelegate");
});

test("a claude launch is wrapped in the same env -S clean-env wrapper", () => {
  const { params } = buildLaunch(claudeInput({ ownerEnv: { PATH: "/usr/bin" } }));
  assert.equal(params.argv[0], ENV_PROGRAM);
  assert.equal(params.argv[3], "/opt/claude/bin/claude");
  assert.match(params.argv[2]!, /PELEGATE_CHILD=\$\{PELEGATE_CHILD\}/);
});

test("a harness-less input is the pi launch (explicit pi equals absent)", () => {
  const absent = buildLaunch(input({}, { cleanEnv: false })).params.argv;
  const explicit = buildLaunch(input({ harness: "pi" }, { cleanEnv: false })).params.argv;
  assert.deepEqual(explicit, absent);
});

test("approval tools: the contract env carries the gated names, and the child reads exactly them", () => {
  assert.equal(APPROVAL_TOOLS_ENV, READER_ENV, "the writer and the reader name one variable");
  const env = contractEnv({ ...contract, approvalTools: ["bash", "mcp__srv__t"] });
  assert.equal(env[APPROVAL_TOOLS_ENV], "bash,mcp__srv__t");
  assert.deepEqual(approvalToolsFromEnv(env), ["bash", "mcp__srv__t"]);
});

test("approval tools off: no variable is set, so a child's environment is what it was", () => {
  for (const approvalTools of [undefined, []]) {
    const env = contractEnv({ ...contract, ...(approvalTools ? { approvalTools } : {}) });
    assert.equal(APPROVAL_TOOLS_ENV in env, false);
    assert.deepEqual(approvalToolsFromEnv(env), []);
  }
  assert.deepEqual(approvalToolsFromEnv({ [APPROVAL_TOOLS_ENV]: " bash , ,write " }), [
    "bash",
    "write",
  ]);
});

test("extra tools: the contract env carries the names, and the child reads exactly them", () => {
  assert.equal(EXTRA_TOOLS_ENV, EXTRA_READER_ENV, "the writer and the reader name one variable");
  const env = contractEnv({ ...contract, extraTools: ["ls", "mcp__srv__t"] });
  assert.deepEqual(extraToolsFromEnv(env), ["ls", "mcp__srv__t"]);
  for (const extraTools of [undefined, []]) {
    const off = contractEnv({ ...contract, ...(extraTools ? { extraTools } : {}) });
    assert.equal(EXTRA_TOOLS_ENV in off, false);
    assert.deepEqual(extraToolsFromEnv(off), []);
  }
});

test("#470: a pi child is named by its label, fresh and resumed, so its terminal title shows it", () => {
  for (const session of [
    { mode: "fresh", sessionId: "child-session" },
    { mode: "resume", file: "/s/child.jsonl" },
  ] as const) {
    const argv = buildLaunch(
      input({ session, contract: { ...contract, label: "titled" } }, { cleanEnv: false }),
    ).params.argv;
    assert.equal(argv.filter((a) => a === "--name").length, 1);
    assert.equal(argv[argv.indexOf("--name") + 1], "titled");
    assert.ok(argv.indexOf("--name") < argv.indexOf("--"));
  }
});

test("a claude launch without its plugin choice is refused rather than started with plugins on", () => {
  assert.throws(
    () => buildLaunch({ ...claudeInput(), claudePlugins: undefined }),
    /plugin choice.*report it/,
  );
});

test("#470: a claude child is named by its label, so its terminal title shows it", () => {
  const argv = buildLaunch(
    claudeInput({ contract: { ...contract, label: "titled" } }, { cleanEnv: false }),
  ).params.argv;
  assert.equal(argv.filter((a) => a === "--name").length, 1);
  assert.equal(argv[argv.indexOf("--name") + 1], "titled");
});

test("a child gets the owner's XDG_STATE_HOME, so both resolve one host identifier", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ownerEnv = { XDG_STATE_HOME: join(dir, "state") };
  const owner = resolveHostIdentity(ownerEnv, "box", dir);
  for (const harness of ["pi", "claude"] as const) {
    const { env } = childEnv(input({ harness, ownerEnv }));
    assert.deepEqual(resolveHostIdentity(env, "box", dir), { ...owner, source: "file" }, harness);
  }
  // Whatever launch.envPassthrough says.
  const narrowed = childEnv(input({ ownerEnv }, { envPassthrough: ["PATH"] })).env;
  assert.equal(narrowed.XDG_STATE_HOME, ownerEnv.XDG_STATE_HOME);
  // Negative control: without it the identifier is another one.
  const other = resolveHostIdentity({}, "box", dir);
  assert.equal(other.ok && owner.ok && other.hostId !== owner.hostId, true);
});

test("a child and a grandchild on either harness get the owner's PELEGATE_HOST_ID, and no other PELEGATE_ variable", () => {
  const ownerEnv = {
    PELEGATE_HOST_ID: "pinned-host",
    PELEGATE_OTHER: "x",
    PELEGATE_LABEL: "stale",
    PELEGATE_CHILD_TURN_HOOKS: "1",
  };
  for (const harness of ["pi", "claude"] as const)
    for (const next of ["pi", "claude"] as const) {
      // Forwarded whatever launch.envPassthrough says.
      const narrow = { envPassthrough: ["PELEGATE_*"] };
      const child = childEnv(input({ harness, ownerEnv }, narrow)).env;
      // Only what the launch itself sets, and the identifier: nothing else of the owner's.
      const own = childEnv(input({ harness }, narrow)).env;
      assert.deepEqual(child, { ...own, [HOST_ID_ENV]: "pinned-host" });
      const grandchild = childEnv(input({ harness: next, ownerEnv: child }, narrow)).env;
      assert.deepEqual(resolveHostIdentity(grandchild, "box", "/nowhere"), {
        ok: true,
        hostId: "pinned-host",
        source: "env",
      });
    }
  assert.equal(HOST_ID_ENV in childEnv(input()).env, false);
});

test("a Claude child has its owner's host identity on its command lines too", () => {
  const ownerEnv = { PELEGATE_HOST_ID: "pinned-host", XDG_STATE_HOME: "/state" };
  const { params } = buildLaunch(
    input({
      harness: "claude",
      claudeRuntime: { nodePath: "/opt/node", mainPath: "/opt/main.ts" },
      claudePlugins: {},
      ownerEnv,
    }),
  );
  const config = JSON.parse(params.argv[params.argv.indexOf("--mcp-config") + 1]!);
  for (const [name, value] of Object.entries(ownerEnv))
    assert.ok(config.mcpServers.pelegate.args.includes(`${name}=${value}`), name);
});

test("a Claude child's command lines name the owner's state home, whatever is passed through", () => {
  const { params } = buildLaunch(
    input(
      {
        harness: "claude",
        claudeRuntime: { nodePath: "/opt/node", mainPath: "/opt/main.ts" },
        claudePlugins: {},
        ownerEnv: { XDG_STATE_HOME: "/state" },
      },
      { envPassthrough: ["PATH"] },
    ),
  );
  const config = JSON.parse(params.argv[params.argv.indexOf("--mcp-config") + 1]!);
  assert.ok(config.mcpServers.pelegate.args.includes("XDG_STATE_HOME=/state"));
  assert.equal(params.env.XDG_STATE_HOME, "/state");
});
