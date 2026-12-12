import assert from "node:assert/strict";
import test from "node:test";
import { CLAUDE_CHILD_PREAMBLE, claudeArgs } from "./claude-launch.ts";

const base = {
  sessionId: "s",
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

test("the preamble tells the child to act on owner envelopes and names the owner tools", () => {
  assert.match(CLAUDE_CHILD_PREAMBLE, /kind="request\|steer\|reply"/);
  assert.match(CLAUDE_CHILD_PREAMBLE, /hook feedback/);
  assert.match(CLAUDE_CHILD_PREAMBLE, /act on them/);
  for (const tool of ["notify_owner", "await_owner", "attach_handoff"])
    assert.match(CLAUDE_CHILD_PREAMBLE, new RegExp(`mcp__pelegate__${tool}`));
  assert.match(CLAUDE_CHILD_PREAMBLE, /final answer .* result/);
});
