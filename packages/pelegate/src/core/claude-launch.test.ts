import assert from "node:assert/strict";
import test from "node:test";
import { CLAUDE_CHILD_PREAMBLE, claudeArgs } from "./claude-launch.ts";

const base = {
  sessionId: "s",
  name: "worker",
  paths: { nodePath: "/n", mainPath: "/m.ts" },
  extraArgs: [] as string[],
};
const flagValues = (argv: string[]) =>
  argv.flatMap((a, i) => (a === "--append-system-prompt" ? [argv[i + 1]!] : []));

test("a claude child with no definition body gets the preamble as its only appended prompt", () => {
  const argv = claudeArgs({ ...base, definitionArgs: ["--model", "opus"] });
  assert.deepEqual(flagValues(argv), [CLAUDE_CHILD_PREAMBLE]);
});

test("a definition body is joined after the preamble in one flag, never a second one", () => {
  const argv = claudeArgs({
    ...base,
    definitionArgs: ["--model", "opus", "--append-system-prompt", "Be brief."],
  });
  assert.deepEqual(flagValues(argv), [`${CLAUDE_CHILD_PREAMBLE}\n\nBe brief.`]);
  assert.ok(argv.includes("--model"));
});

test("granted tools join pelegate's own in one --allowedTools; without any, pelegate's stay", () => {
  const allowed = (definitionArgs: string[]) => {
    const argv = claudeArgs({ ...base, definitionArgs });
    assert.equal(argv.filter((a) => a === "--allowedTools").length, 1);
    return argv[argv.indexOf("--allowedTools") + 1];
  };
  assert.equal(allowed(["--tools", "Read", "--allowedTools", "Read"]), "mcp__pelegate__*,Read");
  assert.equal(allowed(["--tools", ""]), "mcp__pelegate__*");
  assert.ok(claudeArgs({ ...base, definitionArgs: ["--tools", ""] }).includes("--tools"));
});

test("a replaced system prompt still carries the preamble", () => {
  const argv = claudeArgs({ ...base, definitionArgs: ["--system-prompt", "Only this."] });
  assert.equal(argv[argv.indexOf("--system-prompt") + 1], "Only this.");
  assert.deepEqual(flagValues(argv), [CLAUDE_CHILD_PREAMBLE]);
});

test("the preamble tells the child to act on owner envelopes and names the owner tools", () => {
  assert.match(CLAUDE_CHILD_PREAMBLE, /kind="request\|steer\|interrupt\|reply"/);
  assert.match(CLAUDE_CHILD_PREAMBLE, /hook feedback/);
  assert.match(CLAUDE_CHILD_PREAMBLE, /act on them/);
  for (const tool of ["notify_owner", "await_owner", "attach_handoff"])
    assert.match(CLAUDE_CHILD_PREAMBLE, new RegExp(`mcp__pelegate__${tool}`));
  assert.match(CLAUDE_CHILD_PREAMBLE, /final answer .* result/);
});
