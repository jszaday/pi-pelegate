import assert from "node:assert/strict";
import test from "node:test";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import { definitionLaunchArgs } from "./launch-args.ts";

const def = (frontmatter: DefinitionFrontmatter, body = ""): AgentDefinition => ({
  name: "agent",
  path: "/agent.md",
  origin: "global",
  frontmatter: { name: "agent", ...frontmatter },
  body,
});

test("builds exact pi capability arguments", () => {
  const args = definitionLaunchArgs(
    def({
      model: "model-a",
      thinking: false,
      noTools: true,
      noBuiltinTools: false,
      tools: ["read", " grep "],
      excludeTools: ["bash", "write"],
      noSkills: false,
      skills: ["x"],
      noExtensions: true,
      extensions: ["./extensions/local.ts", "/extensions/shared.ts"],
    }),
    {
      bodyPromptPath: "/tmp/prompt.txt",
      skillPaths: ["/skills/local.md", "/skills/shared.md"],
      requiredTools: ["child_tool"],
    },
  );
  assert.deepEqual(args, [
    "--model",
    "model-a",
    "--thinking",
    "off",
    "--append-system-prompt",
    "/tmp/prompt.txt",
    "--no-context-files",
    "--no-tools",
    "--tools",
    "read,grep,child_tool,mcp__",
    "--exclude-tools",
    "bash,write,mcp__",
    "--skill",
    "/skills/local.md",
    "--skill",
    "/skills/shared.md",
    "--no-extensions",
    "--extension",
    "./extensions/local.ts",
    "--extension",
    "/extensions/shared.ts",
  ]);
});

test("keeps omitted tools default and closes an explicit empty allowlist", () => {
  assert.deepEqual(definitionLaunchArgs(def({}), {}), ["--no-context-files", "--no-skills"]);
  assert.deepEqual(definitionLaunchArgs(def({ tools: [] }), { requiredTools: ["child_tool"] }), [
    "--no-context-files",
    "--no-tools",
    "--tools",
    "child_tool,mcp__",
    "--exclude-tools",
    "mcp__",
    "--no-skills",
  ]);
  assert.deepEqual(definitionLaunchArgs(def({ tools: [] }), {}), [
    "--no-context-files",
    "--no-tools",
    "--no-skills",
  ]);
});

test("explicit noSkills wins over inheritSkills; only boolean true inherits", () => {
  const launch = (frontmatter: DefinitionFrontmatter) => definitionLaunchArgs(def(frontmatter), {});
  assert.deepEqual(launch({}), ["--no-context-files", "--no-skills"]);
  assert.deepEqual(launch({ inheritSkills: true }), ["--no-context-files"]);
  assert.deepEqual(launch({ inheritSkills: "true" }), ["--no-context-files", "--no-skills"]);
  assert.deepEqual(launch({ inheritSkills: true, noSkills: true }), [
    "--no-context-files",
    "--no-skills",
  ]);
  assert.deepEqual(launch({ inheritSkills: false, noSkills: false }), ["--no-context-files"]);
});

test("passes native capability combinations through", () => {
  assert.deepEqual(
    definitionLaunchArgs(
      def({
        inheritProjectContext: true,
        noTools: true,
        noBuiltinTools: true,
        noSkills: true,
        noExtensions: true,
        extensions: ["explicit-extension"],
      }),
      { skillPaths: ["/s/SKILL.md"], requiredTools: ["child_tool"] },
    ),
    [
      "--no-tools",
      "--no-builtin-tools",
      "--tools",
      "child_tool,mcp__",
      "--exclude-tools",
      "mcp__",
      "--no-skills",
      "--skill",
      "/s/SKILL.md",
      "--no-extensions",
      "--extension",
      "explicit-extension",
    ],
  );
});

test("systemPromptMode picks the pi flag; no body path means no prompt flag", () => {
  const withPath = { bodyPromptPath: "/p" };
  assert.deepEqual(
    definitionLaunchArgs(
      def({ systemPromptMode: "replace", inheritProjectContext: true }),
      withPath,
    ).slice(0, 2),
    ["--system-prompt", "/p"],
  );
  assert.deepEqual(
    definitionLaunchArgs(def({ inheritProjectContext: true }), withPath).slice(0, 2),
    ["--append-system-prompt", "/p"],
  );
  assert.equal(
    definitionLaunchArgs(def({ inheritProjectContext: true }), {}).includes(
      "--append-system-prompt",
    ),
    false,
  );
});

test("an assignment model takes precedence and drops the definition's thinking; thinking alone overrides", () => {
  const fm = { model: "def/model", thinking: "low", inheritProjectContext: true };
  assert.deepEqual(definitionLaunchArgs(def(fm), {}), [
    "--model",
    "def/model",
    "--thinking",
    "low",
    "--no-skills",
  ]);
  assert.deepEqual(definitionLaunchArgs(def(fm), { model: "x/y" }), [
    "--model",
    "x/y",
    "--no-skills",
  ]);
  assert.deepEqual(definitionLaunchArgs(def(fm), { model: "x/y", thinking: "high" }), [
    "--model",
    "x/y",
    "--thinking",
    "high",
    "--no-skills",
  ]);
  assert.deepEqual(definitionLaunchArgs(def(fm), { thinking: "high" }), [
    "--model",
    "def/model",
    "--thinking",
    "high",
    "--no-skills",
  ]);
  assert.deepEqual(definitionLaunchArgs(def({ model: "  ", inheritProjectContext: true }), {}), [
    "--no-skills",
  ]);
});

test("partial context inheritance appends only the selected context files", () => {
  const files = [
    { path: "/home/.pi/agent/AGENTS.md", kind: "global" as const },
    { path: "/above/AGENTS.md", kind: "ancestor" as const },
    { path: "/repo/AGENTS.md", kind: "project" as const },
  ];
  const launch = (fm: DefinitionFrontmatter) =>
    definitionLaunchArgs(def(fm), { contextFiles: files }).filter(
      (_, i, all) => all[i - 1] === "--append-system-prompt",
    );
  assert.deepEqual(
    launch({
      inheritProjectContext: true,
      inheritGlobalContext: false,
      inheritAncestorContext: false,
    }),
    ["/repo/AGENTS.md"],
  );
  assert.deepEqual(launch({ inheritGlobalContext: true }), ["/home/.pi/agent/AGENTS.md"]);
  assert.deepEqual(launch({}), []);
  // Full inheritance defers to pi's own discovery: no flag, no explicit files.
  assert.deepEqual(
    definitionLaunchArgs(def({ inheritProjectContext: true }), { contextFiles: files }),
    ["--no-skills"],
  );
});

test("relative tool policy emits +required operations and a mcp filter when noTools", () => {
  const args = definitionLaunchArgs(def({ tools: ["-bash", "+extra"] }), {
    requiredTools: ["child_tool"],
  });
  assert.equal(args[args.indexOf("--tools") + 1], "-bash,+extra,+child_tool");
  assert.equal(args[args.indexOf("--exclude-tools") + 1], "bash");
  const closed = definitionLaunchArgs(def({ noTools: true, tools: ["+read"] }), {});
  assert.equal(closed[closed.indexOf("--tools") + 1], "+read,+mcp__");
  assert.equal(closed[closed.indexOf("--exclude-tools") + 1], "mcp__");
  assert.throws(
    () => definitionLaunchArgs(def({ tools: ["-child_tool"] }), { requiredTools: ["child_tool"] }),
    /cannot remove required tool/,
  );
});

test("an invalid thinking level in the definition fails with the allowed levels", () => {
  assert.throws(
    () => definitionLaunchArgs(def({ thinking: "extreme" }), {}),
    /Use one of off, minimal/,
  );
});

test("harness claude contributes only the model without a body; skills and extensions are rejected", () => {
  const claude = (frontmatter: Record<string, unknown>) =>
    ({
      name: "c",
      path: "/c.md",
      origin: "global",
      frontmatter: { harness: "claude", ...frontmatter },
      body: "",
    }) as AgentDefinition;
  assert.deepEqual(
    definitionLaunchArgs(claude({ model: "opus", thinking: "high", noTools: true }), {}),
    ["--model", "opus"],
  );
  assert.throws(
    () => definitionLaunchArgs(claude({ skills: ["x"] }), {}),
    /field skills: not supported with harness claude/,
  );
  assert.throws(
    () => definitionLaunchArgs(claude({ extensions: ["x"] }), {}),
    /field extensions: not supported with harness claude/,
  );
});

test("harness claude passes the body inline as --append-system-prompt, even in replace mode", () => {
  const claude = (frontmatter: Record<string, unknown>) =>
    ({
      name: "c",
      path: "/c.md",
      origin: "global",
      frontmatter: { harness: "claude", model: "opus", ...frontmatter },
      body: "",
    }) as AgentDefinition;
  const expected = ["--model", "opus", "--append-system-prompt", "Be brief."];
  assert.deepEqual(definitionLaunchArgs(claude({}), { bodyPrompt: "Be brief." }), expected);
  assert.deepEqual(
    definitionLaunchArgs(claude({ systemPromptMode: "replace" }), {
      bodyPrompt: "Be brief.",
    }),
    expected,
  );
  // Negative controls: no body adds nothing; pi ignores bodyPrompt and keeps its file flag.
  assert.deepEqual(definitionLaunchArgs(claude({}), { bodyPrompt: "" }), ["--model", "opus"]);
  assert.equal(
    definitionLaunchArgs(
      { ...claude({}), frontmatter: { name: "p" } },
      { bodyPrompt: "x" },
    ).includes("x"),
    false,
  );
});

// -- approvalTools (#235) -------------------------------------------------------------------------

const required = { requiredTools: ["child_tool"] };

test("feature off: without approvalTools the arguments are exactly what they were", () => {
  for (const frontmatter of [
    {},
    { tools: ["read"] },
    { tools: ["+read", "-bash"] },
    { noTools: true },
    { noBuiltinTools: true },
    { approvalTools: [] },
  ] as DefinitionFrontmatter[]) {
    const plain = definitionLaunchArgs(def({ ...frontmatter, approvalTools: undefined }), required);
    assert.deepEqual(definitionLaunchArgs(def(frontmatter), required), plain);
  }
  assert.deepEqual(definitionLaunchArgs(def({}), required), ["--no-context-files", "--no-skills"]);
  assert.deepEqual(definitionLaunchArgs(def({ tools: ["read"] }), required), [
    "--no-context-files",
    "--tools",
    "read,child_tool,mcp__",
    "--exclude-tools",
    "mcp__",
    "--no-skills",
  ]);
});

test("gated names join the child's tools in each tool mode", () => {
  assert.deepEqual(definitionLaunchArgs(def({ approvalTools: ["bash"] }), required), [
    "--no-context-files",
    "--tools",
    "+bash",
    "--no-skills",
  ]);
  const explicit = definitionLaunchArgs(
    def({ tools: ["read"], approvalTools: ["bash"] }),
    required,
  );
  assert.equal(explicit[explicit.indexOf("--tools") + 1], "read,child_tool,bash,mcp__");
  const relative = definitionLaunchArgs(
    def({ tools: ["+read"], approvalTools: ["bash"] }),
    required,
  );
  assert.equal(relative[relative.indexOf("--tools") + 1], "+read,+child_tool,+bash");
});

test("a gated mcp__ name does not change the MCP exclusion computed from granted tools", () => {
  const without = (frontmatter: DefinitionFrontmatter) =>
    definitionLaunchArgs(def(frontmatter), required);
  const gatedMcp = "mcp__srv__tool";
  for (const base of [{ noTools: true }, { tools: ["read"] }] as DefinitionFrontmatter[]) {
    const plain = without(base);
    const gated = without({ ...base, approvalTools: [gatedMcp] });
    assert.deepEqual(
      gated.filter((arg) => arg === "--exclude-tools" || arg === "mcp__"),
      plain.filter((arg) => arg === "--exclude-tools" || arg === "mcp__"),
      JSON.stringify(base),
    );
    assert.ok(gated[gated.indexOf("--tools") + 1]!.split(",").includes(gatedMcp));
    assert.ok(gated.includes("--exclude-tools"), "the exclusion is still there");
  }
  const noBuiltin = without({ noBuiltinTools: true, approvalTools: [gatedMcp] });
  assert.ok(!noBuiltin.includes("--exclude-tools"), "no exclusion appears for a relative gate");
  assert.equal(noBuiltin[noBuiltin.indexOf("--tools") + 1], "+" + gatedMcp);
});

test("a name that is gated and also granted, excluded or required is a definition error naming both", () => {
  const cases: [DefinitionFrontmatter, RegExp][] = [
    [{ tools: ["bash"], approvalTools: ["bash"] }, /approvalTools.*"bash".*tools field/],
    [{ tools: ["+bash"], approvalTools: ["bash"] }, /"bash".*tools field/],
    [{ excludeTools: ["bash"], approvalTools: ["bash"] }, /"bash".*excluded.*excludeTools/],
    [{ tools: ["-bash"], approvalTools: ["bash"] }, /"bash".*excluded/],
    [{ approvalTools: ["child_tool"] }, /"child_tool".*required pelegate tool/],
  ];
  for (const [frontmatter, message] of cases)
    assert.throws(() => definitionLaunchArgs(def(frontmatter), required), message);
});

test("approvalTools with harness claude is refused with the cause and the action", () => {
  assert.throws(
    () => definitionLaunchArgs(def({ harness: "claude", approvalTools: ["bash"] }), {}),
    /approvalTools: not supported with harness claude.*set harness: pi/,
  );
  assert.doesNotThrow(() => definitionLaunchArgs(def({ harness: "claude" }), {}));
});

test('an unexpanded "*" in approvalTools never reaches --tools', () => {
  assert.throws(
    () => definitionLaunchArgs(def({ tools: ["read"], approvalTools: ["*"] }), {}),
    /"\*" was not expanded/,
  );
});
