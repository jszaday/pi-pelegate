import assert from "node:assert/strict";
import test from "node:test";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import {
  composeFrontmatter,
  composeRemovals,
  DEFINITION_FIELDS,
  type DefinitionField,
} from "./agent-definitions.ts";
import {
  claudeDefinitionProblems,
  claudeInheritedModel,
  claudeLaunchArgs,
} from "./claude-launch-args.ts";
import { definitionLaunchArgs } from "./launch-args.ts";

const OWN = ["await_owner", "notify_owner", "attach_handoff", "whoami"];
const def = (frontmatter: DefinitionFrontmatter, body = "Be brief."): AgentDefinition => ({
  name: "c",
  path: "/c.md",
  origin: "global",
  frontmatter: { name: "c", harness: "claude", ...frontmatter },
  body,
});
const args = (frontmatter: DefinitionFrontmatter, body?: string) =>
  claudeLaunchArgs(def(frontmatter, body), { requiredTools: OWN });
const value = (argv: readonly string[], flag: string) =>
  argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
const SERVERS = [
  "mcp__computer-use",
  "mcp__claude-in-chrome",
  "mcp__ide",
  "mcp__workspace",
  "mcp__Claude_Preview",
  "mcp__Claude_Browser",
];
const closed = (...tools: string[]) => [
  "--tools",
  tools.join(","),
  ...(tools.length ? ["--allowedTools", tools.join(",")] : []),
  "--permission-mode",
  "dontAsk",
  "--no-chrome",
  "--disallowedTools",
  [
    ...(tools.includes("Artifact") ? [] : ["mcp__claude-artifacts"]),
    ...SERVERS,
    ...["Glob", "Grep"].filter((tool) => !tools.includes(tool)),
  ].join(","),
];
/** The definition that `layers` compose to, lowest precedence first, as the catalog builds it. */
const layered = (...layers: DefinitionFrontmatter[]): AgentDefinition => {
  let composed: AgentDefinition | undefined;
  for (const layer of layers)
    composed = {
      ...def({}),
      frontmatter: composeFrontmatter(composed?.frontmatter, layer, "c"),
      removals: composeRemovals(composed, layer),
    };
  return composed!;
};

/** A value for each field: the arguments it becomes, or the refusal. `[]` means no argument is due. */
const OUTCOMES = {
  name: [["c", []]],
  description: [["text", []]],
  enabled: [[true, []]],
  harness: [["claude", []]],
  bodyMode: [["append", []]],
  model: [
    ["haiku", ["--model", "haiku"]],
    ["anthropic/claude-haiku-5-5", ["--model", "claude-haiku-5-5"]],
    ["openai/gpt-5", /field model: "openai\/gpt-5" names the provider "openai".*anthropic\//],
  ],
  thinking: [
    ["high", ["--effort", "high"]],
    ["minimal", /field thinking: "minimal" has no counterpart.*Use low/],
    ["off", /field thinking: "off" has no counterpart/],
    [false, /field thinking: "off" has no counterpart/],
  ],
  systemPromptMode: [
    ["append", []],
    ["replace", []],
  ],
  permission: [
    [{}, []],
    [{ bash: "deny" }, /field permission: not supported.*tools/],
  ],
  tools: [
    [["read", "Bash"], closed("Read", "Bash")],
    [[], closed()],
    [["-bash"], ["--disallowedTools", "Bash,PowerShell,Monitor"]],
    [["+read"], /field tools: "\+read" cannot add a tool.*plain name/],
  ],
  excludeTools: [
    [["edit"], ["--disallowedTools", "Edit,NotebookEdit"]],
    [["Editt"], /field excludeTools: "Editt" is not a tool pelegate knows/],
  ],
  // The translation consumes these before a definition gets here.
  piTools: [[[], []]],
  claudeTools: [[[], []]],
  noTools: [
    [true, closed()],
    [false, []],
  ],
  noBuiltinTools: [
    [true, closed()],
    [false, []],
  ],
  approvalTools: [
    [[], []],
    [["bash"], /field approvalTools: not supported with harness claude.*set harness: pi/],
  ],
  skills: [
    [[], []],
    [["x"], /field skills: not supported with harness claude/],
  ],
  noSkills: [
    [true, ["--disable-slash-commands"]],
    [false, []],
  ],
  inheritSkills: [
    [false, ["--disable-slash-commands"]],
    [true, []],
  ],
  extensions: [
    [[], []],
    [["x"], /field extensions: not supported with harness claude/],
  ],
  noExtensions: [
    [false, []],
    [true, /field noExtensions: not supported.*plugins are off unless plugins names them/],
  ],
  agents: [
    [[], []],
    [["scout"], []],
  ],
  // No argument here: the launch turns the list into the child's settings.
  plugins: [
    [[], []],
    [["tool-a@market"], []],
  ],
  inheritGlobalContext: [
    [true, []],
    [false, /field inheritGlobalContext: false is not supported/],
  ],
  inheritAncestorContext: [
    [true, []],
    [false, /field inheritAncestorContext: false is not supported/],
  ],
  inheritProjectContext: [
    [true, []],
    [false, /field inheritProjectContext: false is not supported/],
  ],
} satisfies Record<DefinitionField, [unknown, string[] | RegExp][]>;

test("every definition field is applied or refused for harness claude, by value", () => {
  assert.deepEqual(Object.keys(OUTCOMES).sort(), [...DEFINITION_FIELDS].sort());
  for (const field of DEFINITION_FIELDS)
    for (const [input, expected] of OUTCOMES[field] as [unknown, string[] | RegExp][]) {
      const label = `${field}: ${JSON.stringify(input)}`;
      const problems = claudeDefinitionProblems(def({ [field]: input }), OWN);
      if (expected instanceof RegExp) {
        assert.throws(() => args({ [field]: input }), expected, label);
        assert.equal(problems.length, 1, label);
      } else {
        assert.deepEqual(args({ [field]: input }), expected, label);
        assert.deepEqual(problems, [], label);
      }
    }
});

test("a definition that sets nothing keeps Claude Code's defaults and is not refused", () => {
  assert.deepEqual(args({}), []);
  assert.deepEqual(claudeDefinitionProblems(def({}, ""), OWN), []);
  // Another harness is never judged by these rules.
  assert.deepEqual(claudeDefinitionProblems(def({ harness: "pi", skills: ["x"] }), OWN), []);
});

test("every refused field is reported in one error", () => {
  assert.throws(
    () => args({ skills: ["x"], thinking: "off", tools: ["nope"] }),
    (error: Error) =>
      ["skills", "thinking", "tools"].every((field) => error.message.includes(`field ${field}: `)),
  );
});

test("the body appends to the system prompt, or replaces it in replace mode", () => {
  const bodyPrompt = "Be brief.";
  assert.deepEqual(claudeLaunchArgs(def({}), { bodyPrompt }), [
    "--append-system-prompt",
    bodyPrompt,
  ]);
  assert.deepEqual(claudeLaunchArgs(def({ systemPromptMode: "replace" }), { bodyPrompt }), [
    "--system-prompt",
    bodyPrompt,
  ]);
  assert.throws(() => args({ systemPromptMode: "replace" }, " \n"), /needs a body/);
  // The expanded body decides: a body that only includes an empty file replaces nothing.
  assert.throws(
    () => claudeLaunchArgs(def({ systemPromptMode: "replace" }), { bodyPrompt: "" }),
    /needs a body/,
  );
});

test("pi's tool names and Claude Code's both work, and mean the same tools", () => {
  const expected = "Read,Bash,Edit,Write,Grep,Glob";
  for (const tools of [
    ["read", "bash", "edit", "write", "grep", "find"],
    ["Read", "Bash", "Edit", "Write", "Grep", "Glob"],
  ])
    assert.equal(value(args({ tools }), "--tools"), expected);
});

test("a tool name that cannot be honoured is refused with its own fix", () => {
  const bad: [string, RegExp][] = [
    ["webfetch", /Did you mean WebFetch\?/],
    ["web_search", /not a tool pelegate knows/],
    ["ls", /Use Glob/],
    ["*", /wildcard/],
    ["Bash(git log)", /permission rule.*Claude Code settings/],
    ["mcp__github__search", /no MCP server but its own/],
    ["AskUserQuestion", /waits for a person.*await_owner/],
    ["delegate_agent", /may not delegate.*non-empty agents list.*remove delegate_agent/],
  ];
  for (const [name, reason] of bad) assert.throws(() => args({ tools: ["read", name] }), reason);
  // Excluding a tool that waits for a person is a real restriction.
  assert.equal(
    value(args({ excludeTools: ["AskUserQuestion"] }), "--disallowedTools"),
    "AskUserQuestion",
  );
});

test("removing delegation by its MCP name is refused with the name to use", () => {
  const name = "mcp__pelegate__delegate_agent";
  for (const fields of [{ excludeTools: [name] }, { tools: [`-${name}`] }])
    assert.throws(
      () => args(fields),
      (e: Error) => /Use delegate_agent/.test(e.message) && !/every child keeps/.test(e.message),
    );
});

test("pelegate's own tools: naming one adds nothing, removing one is refused", () => {
  assert.deepEqual(args({ tools: ["read", "notify_owner"] }), closed("Read"));
  assert.deepEqual(args({ tools: ["+notify_owner"] }), []);
  assert.deepEqual(args({ tools: ["mcp__pelegate__notify_owner"] }), closed());
  for (const name of [
    "notify_owner",
    "mcp__pelegate__notify_owner",
    "mcp__pelegate",
    "mcp__pelegate__*",
  ]) {
    assert.throws(() => args({ excludeTools: [name] }), /pelegate's own tool/, name);
    assert.throws(() => args({ tools: [`-${name}`] }), /pelegate's own tool/, name);
  }
  assert.throws(() => args({ excludeTools: ["mcp__*"] }), /wildcard/);
  // The child does not have delegate_agent, so excluding it already holds.
  assert.deepEqual(args({ excludeTools: ["delegate_agent"] }), []);
});

test("exclusions apply to a list, to noTools and to other MCP servers", () => {
  assert.deepEqual(args({ tools: ["read", "bash"], excludeTools: ["bash"] }), closed("Read"));
  assert.deepEqual(args({ noTools: true, tools: ["+read"] }), closed("Read"));
  assert.deepEqual(args({ tools: ["read"], excludeTools: ["Read"] }), closed());
  assert.equal(
    value(args({ excludeTools: ["mcp__github__*"] }), "--disallowedTools"),
    "mcp__github__*",
  );
  assert.throws(
    () => args({ noBuiltinTools: true, tools: ["read"] }),
    /field noBuiltinTools:.*Read/,
  );
});

test("an override that removes a tool never leaves it in place unnoticed", () => {
  const claude: DefinitionFrontmatter = { harness: "claude" };
  const tools = (...names: string[]): DefinitionFrontmatter => ({ tools: names });
  const exclude = (...names: string[]): DefinitionFrontmatter => ({ excludeTools: names });
  const base = tools("read", "bash");
  // The harness may come first, last or between: every order gives the same result.
  const over = (...layers: DefinitionFrontmatter[]) => {
    const results = Array.from({ length: layers.length + 1 }, (_, at) => {
      try {
        const all = [...layers.slice(0, at), claude, ...layers.slice(at)];
        return claudeLaunchArgs(layered(...all), { requiredTools: OWN });
      } catch (error) {
        return (error as Error).message;
      }
    });
    for (const result of results) assert.deepEqual(result, results[0]);
    return results[0]!;
  };
  const refused = (result: string | string[], pattern: RegExp) => {
    assert.equal(typeof result, "string", `launched: ${JSON.stringify(result)}`);
    assert.match(result as string, pattern);
  };
  assert.deepEqual(over(base, tools("-bash")), closed("Read"));
  assert.deepEqual(over(base, tools("- bash")), closed("Read"));
  // The other spelling, and a misspelling, are refused instead of ignored.
  refused(over(base, tools("-Bash")), /grants Bash and removes it with "-Bash"/);
  refused(over(tools("read", "bash", "Bash"), tools("-bash")), /grants Bash and removes it/);
  refused(over(base, tools("-bsh")), /field tools: "bsh" is not a tool/);
  refused(over(tools("bash", "-Bash")), /grants Bash and removes it/);
  refused(over(exclude("bash"), exclude("-Bash")), /"-Bash" does not lift the exclusion of Bash/);
  refused(over(exclude("bash"), exclude("-bsh")), /field excludeTools: "bsh" is not a tool/);
  assert.deepEqual(over(exclude("bash"), exclude("-bash")), []);
  // A later full list, or adding the same name again, ends the removal.
  assert.deepEqual(over(base, tools("-Bash"), tools("bash")), closed("Bash"));
  assert.deepEqual(over(base, tools("-bash"), tools("+bash")), closed("Read", "Bash"));
  // Removing a tool the list does not have already holds, and an empty list stays closed.
  assert.deepEqual(over(base, tools("-WebFetch")), closed("Read", "Bash"));
  assert.deepEqual(over(tools(), tools("-bash")), closed());
  // A pi extension's tool that an override took out does not matter to Claude Code.
  assert.deepEqual(over(tools("read", "my_tool"), tools("-my_tool")), closed("Read"));
  assert.throws(() => args({ tools: ["-bash", "bash"] }), /grants Bash and removes it/);
});

test("a definition that ends on pi has the lists pi always had, whatever a lower layer said", () => {
  for (const harness of ["pi", "claude"] as const) {
    const pi = layered(
      { harness, tools: ["read", "bash"], excludeTools: ["edit"] },
      { tools: ["-Bash"], excludeTools: ["-Edit"] },
      { harness: "pi" },
    );
    assert.deepEqual(pi.frontmatter.tools, ["read", "bash"]);
    assert.deepEqual(pi.frontmatter.excludeTools, ["edit"]);
    const emptied = layered({ harness, tools: [] }, { tools: ["-bash"] }, { harness: "pi" });
    assert.deepEqual(emptied.frontmatter, { harness: "pi", tools: [] });
  }
});

test("pi's and Claude Code's name for a tool remove the same set", () => {
  for (const [pi, claude, removed] of [
    ["bash", "Bash", "Bash,PowerShell,Monitor"],
    ["edit", "Edit", "Edit,NotebookEdit"],
    ["find", "Glob", "Glob"],
  ] as const)
    for (const name of [pi, claude]) {
      assert.equal(value(args({ excludeTools: [name] }), "--disallowedTools"), removed);
      assert.equal(value(args({ tools: [`-${name}`] }), "--disallowedTools"), removed);
      assert.deepEqual(
        args({ tools: ["read", ...removed.split(",")], excludeTools: [name] }),
        closed("Read"),
      );
    }
});

test("a closed list denies the built-in MCP servers and the search tools it does not grant", () => {
  const denied = (...tools: string[]) =>
    value(args({ tools }), "--disallowedTools")!.split(",").sort();
  const all = ["mcp__claude-artifacts", ...SERVERS];
  assert.deepEqual(denied("Read", "Agent"), [...all, "Glob", "Grep"].sort());
  assert.deepEqual(denied("Agent", "grep"), [...all, "Glob"].sort());
  assert.deepEqual(denied("Agent", "find", "grep"), all.sort());
  assert.deepEqual(denied("Artifact", "find", "grep"), [...SERVERS].sort());
  // Claude Code's default set stays as it is, except for what is excluded.
  assert.deepEqual(args({}), []);
  assert.equal(
    value(args({ excludeTools: ["Artifact"] }), "--disallowedTools"),
    "Artifact,mcp__claude-artifacts",
  );
});

test("a model or thinking level chosen for the assignment is mapped or refused, never dropped", () => {
  const call = (input: { model?: string; thinking?: "low" | "off" }) =>
    claudeLaunchArgs(def({ model: "opus", thinking: "high" }), input);
  assert.deepEqual(call({}), ["--model", "opus", "--effort", "high"]);
  // As for pi, the definition's level belongs to the definition's model.
  assert.deepEqual(call({ model: "anthropic/claude-haiku-5-5" }), ["--model", "claude-haiku-5-5"]);
  assert.deepEqual(call({ thinking: "low" }), ["--model", "opus", "--effort", "low"]);
  assert.throws(() => call({ model: "openai/gpt-5" }), /model requested for agent c:.*"openai"/);
  assert.throws(() => call({ thinking: "off" }), /thinking requested for agent c:.*Use low/);
});

test("model names: one rule for a chosen and an inherited model", () => {
  const good: [string, string][] = [
    ["sonnet[1m]", "sonnet[1m]"],
    ["us.anthropic.claude-haiku-4-5-v1:0", "us.anthropic.claude-haiku-4-5-v1:0"],
    [
      "arn:aws:bedrock:us-east-1:1:inference-profile/x",
      "arn:aws:bedrock:us-east-1:1:inference-profile/x",
    ],
    ["anthropic/claude-opus-5-6", "claude-opus-5-6"],
  ];
  for (const [name, id] of good) {
    assert.deepEqual(args({ model: name }), ["--model", id]);
    assert.equal(claudeInheritedModel(name), id);
  }
  for (const name of [
    "openai/gpt-5",
    "openrouter/anthropic/x",
    "anthropic/",
    "anthropic/a/b",
    "opus:high",
  ]) {
    assert.throws(() => args({ model: name }), /field model:/, name);
    assert.equal(claudeInheritedModel(name), undefined, name);
  }
});

test("definitionLaunchArgs routes harness claude here and leaves pi alone", () => {
  assert.deepEqual(definitionLaunchArgs(def({ tools: ["read"] }), {}), closed("Read"));
  assert.equal(
    value(definitionLaunchArgs(def({ harness: "pi", tools: ["read"] }), {}), "--tools"),
    "read,mcp__",
  );
});
