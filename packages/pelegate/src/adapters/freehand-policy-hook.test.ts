import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseNeutralFrontmatter } from "./neutral-frontmatter.ts";
import {
  appendRefusalLine,
  createRefusalReader,
  parsePolicyHookArgs,
  policyHookCommand,
  runPolicyHook,
  shellQuote,
} from "./freehand-policy-hook.ts";

const ARGV = [
  "--cwd",
  "/work",
  "--allow",
  "/work",
  "--log",
  "/log",
  "--network",
  "deny",
  "--writes",
  "confine",
];

/** FreeHand's real hook payload (hooks.py `attach`): event, session, cwd, command. */
const event = (command: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event: "pre_bash", session: "s1", cwd: "/work", command, ...extra });

function run(stdin: string, argv: readonly string[] = ARGV) {
  const logged: string[] = [];
  const result = runPolicyHook({
    stdin,
    argv,
    env: { HOME: "/home/u" },
    tmpdirs: ["/tmp"],
    now: () => "2026-01-01T00:00:00.000Z",
    appendLog: (_path, line) => logged.push(line),
  });
  return { ...result, logged };
}

test("an allowed command exits 0 with nothing on stderr and logs nothing", () => {
  const r = run(event("ls -la && echo hi > out.txt"));
  assert.deepEqual(
    { code: r.code, stderr: r.stderr, logged: r.logged },
    { code: 0, stderr: "", logged: [] },
  );
});

test("a refused command exits non-zero with cause and action under 1000 characters, and is logged", () => {
  const r = run(event("echo x > /etc/pelegate-test"));
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /not run\. Cause: .*\/etc\/pelegate-test/);
  assert.match(r.stderr, /Action: write only under the working directory/);
  assert.ok(r.stderr.length < 1000);
  const line = JSON.parse(r.logged[0]!);
  assert.equal(line.rule, "writes");
  assert.equal(line.command, "echo x > /etc/pelegate-test");
  assert.equal(line.at, "2026-01-01T00:00:00.000Z");
  const net = run(event("curl http://127.0.0.1:1"));
  assert.notEqual(net.code, 0);
  assert.match(net.stderr, /curl reaches the network.*Action: work with local files/);
});

test("the payload's cwd is the base for relative paths, and the allow list comes from the arguments", () => {
  assert.equal(
    run(event("echo x > a.txt", { cwd: "/elsewhere" })).code,
    0,
    "the payload's cwd is the working directory",
  );
  assert.notEqual(run(event("echo x > ../a.txt", { cwd: "/elsewhere" })).code, 0);
  assert.equal(
    run(event("echo x > /work/a.txt", { cwd: "/elsewhere" })).code,
    0,
    "--allow dirs stay allowed",
  );
  assert.equal(run(event("echo x > /tmp/a.txt")).code, 0);
});

test("opt-out switches in the arguments lift only their rule", () => {
  const args = (network: string, writes: string) => [
    "--cwd",
    "/work",
    "--network",
    network,
    "--writes",
    writes,
  ];
  assert.equal(run(event("curl x"), args("allow", "confine")).code, 0);
  assert.notEqual(run(event("echo x > /etc/y"), args("allow", "confine")).code, 0);
  assert.equal(run(event("echo x > /etc/y"), args("deny", "allow")).code, 0);
  assert.notEqual(run(event("curl x"), args("deny", "allow")).code, 0);
});

test("anything unexpected fails closed with a message naming cause and action", () => {
  for (const [stdin, argv, cause] of [
    ["not json", ARGV, /not JSON/],
    ["", ARGV, /not JSON/],
    ["null", ARGV, /no string `command`/],
    [JSON.stringify({ event: "pre_bash" }), ARGV, /no string `command`/],
    [event(42), ARGV, /no string `command`/],
    [event("ls"), ["--bogus"], /bad arguments.*unknown argument/],
    [event("ls"), [], /bad arguments.*--cwd must be an absolute path/],
    [event("ls"), ["--cwd", "/w", "--network", "maybe"], /--network must be deny or allow/],
    [event("echo 'open"), ARGV, /unterminated single quote/],
  ] as const) {
    const r = run(stdin, argv);
    assert.notEqual(r.code, 0, stdin);
    assert.match(r.stderr, cause);
    assert.match(r.stderr, /Action:/);
  }
});

test("a log failure never turns a refusal into an allow", () => {
  const r = runPolicyHook({
    stdin: event("echo x > /etc/y"),
    argv: ARGV,
    env: {},
    tmpdirs: [],
    now: () => "t",
    appendLog: () => {
      throw new Error("disk full");
    },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Cause:/);
});

test("parsePolicyHookArgs reads every flag and the hook command line round-trips through the shell quoting", () => {
  const command = policyHookCommand({
    nodePath: "/opt/my node/bin/node",
    nodeArgs: ["--no-warnings"],
    mainPath: "/p/main.ts",
    cwd: "/w d",
    allow: ["/w d", "/tmp"],
    home: "/home/u",
    log: "/l/it's.jsonl",
    policy: { network: "allow", writes: "confine" },
  });
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.match(
    command,
    /^'\/opt\/my node\/bin\/node' '--no-warnings' '\/p\/main\.ts' 'freehand-policy'/,
  );
  assert.ok(command.includes(`'/l/it'\\''s.jsonl'`));
  const parsed = parsePolicyHookArgs([
    "--cwd",
    "/w d",
    "--allow",
    "/w d",
    "--allow",
    "/tmp",
    "--home",
    "/h",
    "--log",
    "/l",
    "--network",
    "allow",
    "--writes",
    "confine",
  ]);
  assert.deepEqual(parsed, {
    ok: true,
    value: {
      cwd: "/w d",
      allow: ["/w d", "/tmp"],
      home: "/h",
      log: "/l",
      policy: { network: "allow", writes: "confine" },
    },
  });
});

test("the refusal reader reports each refusal once, bounded, and nothing when there are none", () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fhpol-"));
  try {
    const log = join(dir, "refusals.jsonl");
    const read = createRefusalReader(log);
    assert.equal(read(), undefined, "no file yet");
    writeFileSync(log, "");
    assert.equal(read(), undefined);
    appendRefusalLine(log, `${JSON.stringify({ rule: "writes", command: "echo x > /etc/y" })}\n`);
    appendRefusalLine(
      log,
      `${JSON.stringify({ rule: "network", command: "curl http://127.0.0.1:1" })}\n`,
    );
    const note = read()!;
    assert.match(
      note,
      /^\[pelegate policy: 2 commands were refused during this assignment and did not run: \[writes\] echo x > \/etc\/y; \[network\] curl http:\/\/127\.0\.0\.1:1\./,
    );
    assert.equal(read(), undefined, "already reported");
    for (let i = 0; i < 8; i++)
      appendFileSync(
        log,
        `${JSON.stringify({ rule: "writes", command: `touch /etc/${i}${"x".repeat(300)}` })}\n`,
      );
    appendFileSync(log, "garbage line\n");
    const many = read()!;
    assert.match(many, /9 commands were refused/);
    assert.match(many, /and 4 more/);
    assert.ok(many.length < 1000, `${many.length}`);
    assert.equal(readFileSync(log, "utf8").split("\n").length > 9, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI's frontmatter parser reads every freehandPolicy form (a nested mapping would be skipped as a definition)", () => {
  const read = (line: string) =>
    parseNeutralFrontmatter(`---\nname: f\n${line}\n---\nbody`).frontmatter.freehandPolicy;
  assert.equal(read("freehandPolicy: off"), "off");
  assert.deepEqual(read("freehandPolicy: [allow-network, allow-writes]"), [
    "allow-network",
    "allow-writes",
  ]);
  assert.deepEqual(read("freehandPolicy:\n  - allow-network"), ["allow-network"]);
});
