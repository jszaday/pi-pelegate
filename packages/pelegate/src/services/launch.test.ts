import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { CLAUDE_CHILD_PREAMBLE } from "../core/claude-launch.ts";
import {
  buildLaunch,
  childEnv,
  contractEnv,
  ENV_PROGRAM,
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
    "--approve",
    "--model",
    "anthropic/opus",
    "--thinking",
    "high",
    "--verbose",
  ]);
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
    contractEnv(contract),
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
      ...patch,
    },
    launch,
  );

test("a claude launch builds the frozen argv, with inline JSON that parses back to the contract", () => {
  const { params } = buildLaunch(
    claudeInput(
      { definitionArgs: ["--model", "opus"], ownerModel: "ignored/model" },
      { cleanEnv: false, extraArgs: ["--verbose"] },
    ),
  );
  const a = params.argv;
  assert.equal(a[0], "/opt/claude/bin/claude");
  assert.deepEqual(a.slice(1, 3), ["--session-id", "child-session"]);
  assert.equal(a[3], "--settings");
  const node = `'${claudePaths.nodePath}'`;
  const main = `'${claudePaths.mainPath}'`;
  const rewake = {
    type: "command",
    command: `${node} ${main} hook rewake`,
    asyncRewake: true,
    timeout: 3600,
  };
  assert.deepEqual(JSON.parse(a[4]!), {
    hooks: {
      SessionStart: [{ hooks: [rewake] }],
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
  assert.equal(a[5], "--mcp-config");
  assert.deepEqual(JSON.parse(a[6]!), {
    mcpServers: {
      pelegate: {
        command: claudePaths.nodePath,
        args: [claudePaths.mainPath, "mcp"],
      },
    },
  });
  assert.deepEqual(a.slice(7), [
    "--strict-mcp-config",
    "--allowedTools",
    "mcp__pelegate__*",
    "--model",
    "opus",
    "--append-system-prompt",
    CLAUDE_CHILD_PREAMBLE,
    "--verbose",
  ]);
  for (const pi of ["--extension", "--approve", "--thinking", "--skill"])
    assert.ok(!a.includes(pi));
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
  const settings = JSON.parse(params.argv[4]!) as {
    hooks: { SessionStart: { hooks: { command: string }[] }[] };
  };
  assert.equal(
    settings.hooks.SessionStart[0]!.hooks[0]!.command,
    `'/o'\\''dd dir/node' '/a b/main.ts' hook rewake`,
  );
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
  // Both harnesses learn the state root, so owner and child agree on it.
  assert.equal(claude.PELEGATE_DATA_DIR, "/agent/pelegate");
  // Negative control: a pi child with the same narrow allowlist does not get them.
  const pi = childEnv(input({ ownerEnv }, narrow)).env;
  assert.equal(pi.HOME, undefined);
  assert.equal(pi.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(pi.PI_SUBAGENT_CHILD, "1");
  assert.equal(pi.PI_PROGRAM_STATUS, "1");
  assert.equal(pi.PI_CODING_AGENT_DIR, "/agent");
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

// ---- the FreeHand variant (experimental driver launch) -----------------------------------------

const freehandInput = (patch: Partial<LaunchInput> = {}, launch: Record<string, unknown> = {}) =>
  input(
    {
      piPath: "/opt/fh/bin/freehand",
      harness: "freehand",
      claudeRuntime: claudePaths,
      ...patch,
    },
    launch,
  );

test("a freehand launch runs the driver under node, with freehand's path as an argument", () => {
  const { params } = buildLaunch(
    freehandInput(
      {
        definitionArgs: ["--model", "qwen3-8b", "--append-system-prompt", "Be brief."],
        ownerModel: "ignored/model",
      },
      { cleanEnv: false, extraArgs: ["--verbose"] },
    ),
  );
  assert.deepEqual(params.argv, [
    claudePaths.nodePath,
    claudePaths.mainPath,
    "freehand-child",
    "--freehand",
    "/opt/fh/bin/freehand",
    "--session-id",
    "child-session",
    "--model",
    "qwen3-8b",
    "--append-system-prompt",
    "Be brief.",
  ]);
  assert.ok(!params.argv.includes("--verbose"), "pi's extraArgs are not forwarded");
  assert.ok(!params.argv.includes("ignored/model"), "the owner's pi model id means nothing here");
});

test("a freehand launch is wrapped in the env -S wrapper around node, and keeps FREEHAND_* names", () => {
  const { params } = buildLaunch(
    freehandInput(
      { ownerEnv: { PATH: "/usr/bin", FREEHAND_HOME: "/fh", OTHER: "x" } },
      { envPassthrough: ["LANG"] },
    ),
  );
  assert.equal(params.argv[0], ENV_PROGRAM);
  assert.equal(params.argv[3], claudePaths.nodePath);
  assert.equal(params.env.FREEHAND_HOME, "/fh");
  assert.equal(params.env.PATH, "/usr/bin");
  assert.equal(params.env.OTHER, undefined);
  assert.equal(params.env.PI_SUBAGENT_CHILD, undefined);
  assert.equal(params.env.PELEGATE_CHILD, "1");
});

test("a freehand launch refuses resume and a missing runtime, naming the cause", () => {
  assert.throws(
    () => buildLaunch(freehandInput({ session: { mode: "resume", file: "/s.jsonl" } })),
    /launches fresh/,
  );
  assert.throws(
    () => buildLaunch(freehandInput({ claudeRuntime: undefined as never })),
    /launches fresh/,
  );
});
