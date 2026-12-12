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

test("harness freehand contributes the model and the inline body; skills and extensions are rejected", () => {
  const freehand = (frontmatter: Record<string, unknown>) =>
    ({
      name: "f",
      path: "/f.md",
      origin: "global",
      frontmatter: { harness: "freehand", ...frontmatter },
      body: "",
    }) as AgentDefinition;
  assert.deepEqual(
    definitionLaunchArgs(freehand({ model: "qwen3-8b", thinking: "high", noTools: true }), {
      bodyPrompt: "Be brief.",
      bodyPromptPath: "/ignored",
    }),
    [
      "--model",
      "qwen3-8b",
      "--append-system-prompt",
      "Be brief.",
      "--policy-network",
      "deny",
      "--policy-writes",
      "confine",
    ],
  );
  assert.throws(
    () => definitionLaunchArgs(freehand({ skills: ["x"] }), {}),
    /field skills: not supported with harness freehand/,
  );
  assert.throws(
    () => definitionLaunchArgs(freehand({ extensions: ["x"] }), {}),
    /field extensions: not supported with harness freehand/,
  );
});

test("freehandPolicy reaches the argv: default is on, off and each switch opt out, other harnesses reject it", () => {
  const def = (harness: string, freehandPolicy?: unknown) =>
    ({
      name: "f",
      path: "/f.md",
      origin: "global",
      frontmatter: { harness, ...(freehandPolicy !== undefined ? { freehandPolicy } : {}) },
      body: "",
    }) as AgentDefinition;
  const policy = (value?: unknown) => definitionLaunchArgs(def("freehand", value), {}).join(" ");
  assert.equal(policy(), "--policy-network deny --policy-writes confine");
  assert.equal(policy([]), "--policy-network deny --policy-writes confine");
  assert.equal(policy("default"), "--policy-network deny --policy-writes confine");
  assert.equal(policy("off"), "--policy-network allow --policy-writes allow");
  assert.equal(policy(["allow-network"]), "--policy-network allow --policy-writes confine");
  assert.equal(policy(["allow-writes"]), "--policy-network deny --policy-writes allow");
  assert.equal(
    policy(["allow-network", "allow-writes"]),
    "--policy-network allow --policy-writes allow",
  );
  for (const harness of ["pi", "claude"])
    assert.throws(
      () => definitionLaunchArgs(def(harness, "off"), {}),
      /field freehandPolicy: only applies to harness freehand\. Remove freehandPolicy/,
    );
});
