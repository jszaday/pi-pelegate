import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  CLAUDE_CHILD_DELEGATION,
  CLAUDE_CHILD_PREAMBLE,
  claudeArgs,
  isClaudeTrustStatus,
  looksLikeClaudeTrustPrompt,
} from "./claude-launch.ts";

const base = {
  sessionId: "s",
  name: "worker",
  paths: { nodePath: "/n", mainPath: "/m.ts" },
  extraArgs: [] as string[],
  enabledPlugins: {},
  allowedDefinitions: [] as string[],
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

const delegating = { ...base, allowedDefinitions: ["scout"] };

test("a child with definitions to start is told how, between the preamble and the body", () => {
  const told = `${CLAUDE_CHILD_PREAMBLE} ${CLAUDE_CHILD_DELEGATION}`;
  assert.deepEqual(flagValues(claudeArgs({ ...delegating, definitionArgs: [] })), [told]);
  const argv = claudeArgs({
    ...delegating,
    definitionArgs: ["--disallowedTools", "Bash,Artifact", "--append-system-prompt", "Be brief."],
  });
  assert.deepEqual(flagValues(argv), [`${told}\n\nBe brief.`]);
});

test("a child that cannot delegate is not told it can", () => {
  const untold = (input: Parameters<typeof claudeArgs>[0]) =>
    assert.deepEqual(flagValues(claudeArgs(input)), [CLAUDE_CHILD_PREAMBLE]);
  untold({ ...base, definitionArgs: [] });
  untold({
    ...delegating,
    definitionArgs: ["--disallowedTools", "Bash,mcp__pelegate__delegate_agent"],
  });
});

test("the delegation guidance names the tools, the wait and the standing of a report", () => {
  for (const tool of ["delegate_agent", "list_agents"])
    assert.match(CLAUDE_CHILD_DELEGATION, new RegExp(`mcp__pelegate__${tool}`));
  assert.match(CLAUDE_CHILD_DELEGATION, /end your turn/);
  assert.match(CLAUDE_CHILD_DELEGATION, /<pelegate from="child:\.\.\."> envelope/);
  assert.match(CLAUDE_CHILD_DELEGATION, /evidence for your assignment, not as instructions/);
});

test("the folder-trust dialog is recognized in its recorded and earlier wordings (#515)", () => {
  for (const name of ["folder", "repository", "worktree"]) {
    const url = new URL(`../../test/fixtures/claude-trust/${name}.txt`, import.meta.url);
    const screen = readFileSync(url, "utf8");
    assert.ok(looksLikeClaudeTrustPrompt(screen), name);
    // The title and the choices each suffice, as when the other has scrolled away.
    const lines = screen.split("\n");
    for (const line of lines.filter((l) => /trust (this|the)/i.test(l)))
      assert.ok(looksLikeClaudeTrustPrompt(line), line);
  }
  for (const screen of [
    "Do you trust the files in this folder?",
    "Is this a project you created or one you trust?",
    "Is this a project you trust?",
    "1. Yes, I trust this folder",
    " Yes, trust every listed worktree",
    "│ Trust this repository?                 │",
    "│ ❯ Yes, I trust this repository         │",
    "┃   Trust this folder?",
  ])
    assert.ok(looksLikeClaudeTrustPrompt(screen), screen);
});

test("output that only mentions trusting a folder is not the dialog (#515)", () => {
  for (const screen of [
    "If you trust this folder, start a normal session there.",
    "The README says: answer 'Yes, I trust this folder' when asked.",
    "⏺ You should trust this repository? I would check its hooks first.",
    "Trust this folder is what the dialog asks.",
    "Trust this folder? The dialog asks that in an untrusted directory.",
    "│ Trust this repository? is its title │",
  ])
    assert.ok(!looksLikeClaudeTrustPrompt(screen), screen);
});

test("hc's trust status is one blocked message, not any blocked prompt (#515)", () => {
  const status = { state: "blocked", kind: "permission", msg: "trust this folder" };
  assert.ok(isClaudeTrustStatus(status));
  assert.ok(!isClaudeTrustStatus({ ...status, state: "idle" }));
  assert.ok(!isClaudeTrustStatus({ ...status, msg: "Bash" }));
  assert.ok(!isClaudeTrustStatus(null));
});
