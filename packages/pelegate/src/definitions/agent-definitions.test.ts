// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: rewritten for pelegate's definition catalog and frontmatter port.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import {
  approvalToolNames,
  asLeaf,
  checkAgentReferences,
  composeFrontmatter,
  configuredThinking,
  configuredToolPolicy,
  contextInheritance,
  definitionDelegationEnabled,
  matchesToolPattern,
  summarize,
  toolPolicyAllowsName,
  unknownFrontmatterFields,
  validateFrontmatter,
  withDefaults,
} from "./agent-definitions.ts";

const def = (frontmatter: DefinitionFrontmatter, name = "policy"): AgentDefinition => ({
  name,
  path: `/${name}.md`,
  origin: "global",
  frontmatter: { name, ...frontmatter },
  body: "",
});
const merge = (base: DefinitionFrontmatter | undefined, override: DefinitionFrontmatter) =>
  composeFrontmatter(base, override, "sample");

test("array modifiers compose in order, preserve replacement, and retain relative tools", () => {
  assert.deepEqual(
    merge(
      {
        name: "sample",
        tools: ["read", "bash"],
        skills: ["one", "two"],
        extensions: ["a"],
        agents: ["scout"],
      },
      {
        name: "sample",
        tools: ["+write", "-bash"],
        skills: ["+three", "-one"],
        extensions: ["-missing", "+b"],
        agents: ["-scout", "+reviewer"],
      },
    ),
    {
      name: "sample",
      tools: ["read", "write"],
      skills: ["two", "three"],
      extensions: ["a", "b"],
      agents: ["reviewer"],
    },
  );
  assert.deepEqual(
    merge(
      { name: "sample", skills: ["one", "two"] },
      { name: "sample", skills: ["replacement", "+extra"] },
    ).skills,
    ["replacement", "extra"],
  );
  assert.deepEqual(merge({ name: "sample" }, { name: "sample", tools: ["read", "+write"] }).tools, [
    "read",
    "write",
  ]);
  assert.deepEqual(merge({ name: "sample" }, { name: "sample", tools: ["read,+bash"] }).tools, [
    "read",
    "bash",
  ]);
  assert.deepEqual(
    merge({ name: "sample", tools: ["read", "write"] }, { name: "sample", tools: ["read,-write"] })
      .tools,
    ["read"],
  );
  assert.deepEqual(
    merge({ name: "sample", tools: ["+extra", "-bash"] }, { name: "sample", tools: ["+write"] })
      .tools,
    ["+extra", "-bash", "+write"],
  );
  assert.deepEqual(
    merge(
      { name: "sample", tools: ["+extra", "-bash"] },
      { name: "sample", tools: ["read", "+write"] },
    ).tools,
    ["read", "write"],
  );
});

test("standalone modifiers resolve from empty defaults", () => {
  const effective = merge(undefined, { name: "s", skills: ["+a"], agents: ["+scout", "+scout"] });
  assert.deepEqual(effective.skills, ["a"]);
  assert.deepEqual(effective.agents, ["scout"]);
});

test("overlays merge scalars and false values", () => {
  assert.deepEqual(
    merge(
      { name: "agent", model: "base/model", noTools: true, tools: ["read"], skills: ["base"] },
      { name: "agent", model: "override/model", noTools: false, tools: [], skills: ["override"] },
    ),
    { name: "agent", model: "override/model", noTools: false, tools: [], skills: ["override"] },
  );
});

test("raw modifiers and duplicate explicit agents are rejected before composition", () => {
  assert.throws(
    () => merge({ name: "s", skills: ["inherited"] }, { name: "s", skills: ["-"] }),
    /field skills: modifiers require a non-empty name/,
  );
  assert.throws(
    () =>
      merge(
        { name: "s", agents: ["inherited"] },
        { name: "s", agents: ["scout", "scout", "+reviewer"] },
      ),
    /field agents: must be an array with unique explicit names/,
  );
  assert.throws(
    () => merge({ name: "s" }, { name: "s", tools: ["+read*"] }),
    /modifiers require exact tool names without wildcards/,
  );
});

test("malformed fields are rejected with the field name and rule", () => {
  const bad: Array<[string, unknown, RegExp]> = [
    ["tools", "read", /must be an array/],
    ["skills", ["ok", 1], /must be an array/],
    ["extensions", [""], /must be an array/],
    ["tools", ["   "], /must be an array/],
    ["agents", ["scout", "scout"], /must be an array with unique explicit names/],
    ["noTools", "true", /must be a boolean/],
    ["noBuiltinTools", 1, /must be a boolean/],
    ["enabled", null, /must be a boolean/],
    ["inheritGlobalContext", "false", /must be a boolean/],
    ["inheritAncestorContext", 1, /must be a boolean/],
    ["permission", "allow", /must be a mapping/],
    ["model", [], /model.*must be a non-empty string/],
    ["thinking", 1, /thinking.*must be one of/],
    ["systemPromptMode", false, /systemPromptMode.*must be append or replace/],
    ["bodyMode", "merge", /bodyMode.*must be append or replace/],
    ["description", 3, /description.*must be a string/],
    ["harness", "codex", /field harness: must be one of pi, claude/],
    ["harness", true, /field harness: must be one of pi, claude/],
  ];
  for (const [field, value, message] of bad)
    assert.throws(
      () =>
        validateFrontmatter({ name: "custom", [field]: value }, "/custom.md", {
          allowBodyMode: true,
        }),
      message,
      field,
    );
  assert.throws(() => validateFrontmatter({}, "/x.md"), /field name: must be a non-empty string/);
  assert.throws(
    () => validateFrontmatter({ name: "x", bodyMode: "append" }, "/x.md"),
    /bodyMode: only valid when overlaying/,
  );
  assert.doesNotThrow(() =>
    validateFrontmatter(
      { name: "ok", thinking: false, permission: { a: 1 }, tools: ["+a", "-b"] },
      "/ok.md",
    ),
  );
});

test("unknown keys are reported, known ones are not", () => {
  assert.deepEqual(unknownFrontmatterFields({ name: "a", tools: [], systemPromptFiles: [] }), [
    "systemPromptFiles",
  ]);
  assert.deepEqual(
    unknownFrontmatterFields({ name: "a", inheritSkills: true, permission: {} }),
    [],
  );
});

test("thinking maps false to off and rejects unknown levels", () => {
  assert.equal(configuredThinking(def({ thinking: false })), "off");
  assert.equal(configuredThinking(def({ thinking: "high" })), "high");
  assert.equal(configuredThinking(def({})), undefined);
  assert.throws(
    () => configuredThinking(def({ thinking: "extreme" })),
    /invalid thinking level.*Use one of/,
  );
});

test("relative tool policy keeps selection while terminal removals stay denied", () => {
  const definition = def({ tools: ["-bash", "+extra", "-write", "+write"] });
  const policy = configuredToolPolicy(definition, ["child_tool"]);
  assert.equal(policy.mode, "relative");
  assert.deepEqual(policy.excluded, ["bash"]);
  assert.equal(toolPolicyAllowsName(policy, new Set(), "read"), true);
  assert.equal(toolPolicyAllowsName(policy, new Set(), "bash"), false);
  assert.equal(toolPolicyAllowsName(policy, new Set(), "extra"), true);
  assert.throws(
    () => configuredToolPolicy(def({ tools: ["-child_tool"] }), ["child_tool"]),
    /cannot remove required tool "child_tool".*Delete that/,
  );
});

test("wildcard exclusions reject required-tool overlap and escape regex syntax", () => {
  const cases: Array<[DefinitionFrontmatter, string, string]> = [
    [{ excludeTools: ["await_*"] }, "await_*", "await_owner"],
    [{ tools: ["read"], excludeTools: ["list*"] }, "list*", "list_peers"],
    [{ excludeTools: ["tool.[x]+?*"] }, "tool.[x]+?*", "tool.[x]+?name"],
  ];
  for (const [frontmatter, pattern, required] of cases)
    assert.throws(
      () => configuredToolPolicy(def(frontmatter), [required]),
      (error: Error) =>
        error.message.includes(
          `excludeTools pattern ${JSON.stringify(pattern)} matches required tool ${JSON.stringify(required)}`,
        ) && /Narrow the pattern/.test(error.message),
    );
  // Negative control: the regex-special pattern does not match a different literal name.
  assert.equal(matchesToolPattern("tool.[x]+?*", "toolAxxname"), false);
  assert.equal(matchesToolPattern("ask.?*", "ask.?z"), true);
  assert.deepEqual(configuredToolPolicy(def({ excludeTools: ["ask.?*", "xask_*"] }), []).excluded, [
    "ask.?*",
    "xask_*",
  ]);
});

test("tool policy name predicate applies allow and exclude patterns with required overrides", () => {
  const definition = def({ tools: ["read*", "write"], excludeTools: ["read_secret"] });
  const required = new Set(["read_required"]);
  const policy = configuredToolPolicy(definition, [...required]);
  assert.equal(toolPolicyAllowsName(policy, required, "read_file"), true);
  assert.equal(toolPolicyAllowsName(policy, required, "read_secret"), false);
  assert.equal(toolPolicyAllowsName(policy, required, "write"), true);
  assert.equal(toolPolicyAllowsName(policy, required, "bash"), false);
  assert.equal(toolPolicyAllowsName(policy, required, "read_required"), true);
  assert.equal(toolPolicyAllowsName(configuredToolPolicy(def({}), []), new Set(), "bash"), true);
});

test("delegation needs an agents list and a tool policy that keeps delegate_agent", () => {
  assert.equal(definitionDelegationEnabled(def({ agents: ["scout"] })), true);
  assert.equal(definitionDelegationEnabled(def({})), false);
  assert.equal(definitionDelegationEnabled(def({ agents: ["scout"], tools: ["-bash"] })), true);
  assert.equal(
    definitionDelegationEnabled(def({ agents: ["scout"], tools: ["-delegate_agent"] })),
    false,
  );
  assert.equal(
    definitionDelegationEnabled(def({ agents: ["scout"], excludeTools: ["delegate_agent"] })),
    false,
  );
  assert.equal(definitionDelegationEnabled(def({ agents: ["scout"], noTools: true })), false);
  assert.equal(
    definitionDelegationEnabled(
      def({ agents: ["scout"], noTools: true, tools: ["+delegate_agent"] }),
    ),
    true,
  );
  assert.equal(definitionDelegationEnabled(def({ agents: ["scout"], tools: [] })), false);
  assert.equal(definitionDelegationEnabled(def({ agents: ["scout"], tools: ["read"] })), true);
});

test("leaf projection removes agents and the delegation tool without mutating the original", () => {
  const original = def({ agents: ["scout"], tools: ["read", "delegate_agent"] });
  const leaf = asLeaf(original);
  assert.equal(leaf.frontmatter.agents, undefined);
  assert.deepEqual(leaf.frontmatter.tools, ["read"]);
  assert.deepEqual(original.frontmatter.agents, ["scout"]);
  assert.equal(definitionDelegationEnabled(leaf), false);
  assert.equal(asLeaf(def({})).frontmatter.tools, undefined);
});

test("leaf projection also strips the +delegate_agent modifier spelling", () => {
  const leaf = asLeaf(def({ tools: ["read", "+delegate_agent", "+ delegate_agent", "+grep"] }));
  assert.deepEqual(leaf.frontmatter.tools, ["read", "+grep"]);
  assert.deepEqual(asLeaf(def({ tools: ["+delegate_agent"] })).frontmatter.tools, []);
});

test("context inheritance: project implies global and ancestor unless a flag opts out", () => {
  assert.deepEqual(contextInheritance(def({})), { global: false, ancestor: false, project: false });
  assert.deepEqual(contextInheritance(def({ inheritProjectContext: true })), {
    global: true,
    ancestor: true,
    project: true,
  });
  assert.deepEqual(
    contextInheritance(
      def({
        inheritProjectContext: true,
        inheritGlobalContext: false,
        inheritAncestorContext: false,
      }),
    ),
    { global: false, ancestor: false, project: true },
  );
  assert.deepEqual(contextInheritance(def({ inheritGlobalContext: true })), {
    global: true,
    ancestor: false,
    project: false,
  });
});

test("enabled defaults to true; summaries carry origin and model", () => {
  const withDefault = withDefaults(def({ description: "d", model: "a/b" }));
  assert.equal(withDefault.frontmatter.enabled, true);
  assert.deepEqual(summarize(withDefault), {
    name: "policy",
    description: "d",
    origin: "global",
    enabled: true,
    harness: "pi",
    model: "a/b",
  });
  assert.equal(summarize(withDefaults(def({ harness: "claude" }))).harness, "claude");
  assert.equal(summarize(withDefaults(def({ enabled: false }))).enabled, false);
  assert.equal(withDefaults(def({})).frontmatter.harness, "pi");
  assert.equal(withDefaults(def({ harness: "claude" })).frontmatter.harness, "claude");
  assert.equal("model" in summarize(withDefaults(def({ model: "  " }))), false);
});

test("agent references report missing and disabled targets", () => {
  const all = [def({}, "scout"), def({ enabled: false }, "off")];
  assert.deepEqual(checkAgentReferences(def({ agents: ["scout", "off", "ghost"] }), all), {
    missing: ["ghost"],
    disabled: ["off"],
  });
  assert.deepEqual(checkAgentReferences(def({}), all), { missing: [], disabled: [] });
});

test("harness accepts pi and claude and is a known field", () => {
  for (const harness of ["pi", "claude"] as const)
    validateFrontmatter({ name: "x", harness }, "/x.md");
  validateFrontmatter({ name: "x" }, "/x.md");
  assert.deepEqual(unknownFrontmatterFields({ name: "x", harness: "claude" }), []);
});

test("approvalTools: exact names compose with +name and -name like tools", () => {
  const base = { approvalTools: ["bash", "write"] } as DefinitionFrontmatter;
  assert.deepEqual(approvalToolNames(base), ["bash", "write"]);
  const merged = merge(base, { approvalTools: ["+edit", "-write"] });
  assert.deepEqual(approvalToolNames(merged), ["bash", "edit"]);
  assert.deepEqual(approvalToolNames({} as DefinitionFrontmatter), []);
});

test("approvalTools: a pattern, comma list or space is refused with the field and the action", () => {
  for (const bad of ["ba*", "bash,write", "two words"])
    assert.throws(
      () => validateFrontmatter({ name: "x", approvalTools: [bad] }, "/x.md"),
      /field approvalTools:.*exact tool name.*without wildcards, commas or spaces/,
      bad,
    );
  assert.doesNotThrow(() => validateFrontmatter({ name: "x", approvalTools: ["bash"] }, "/x.md"));
});

test("approvalTools: a name also granted or excluded fails validation naming both fields", () => {
  assert.throws(
    () => validateFrontmatter({ name: "x", tools: ["bash"], approvalTools: ["bash"] }, "/x.md"),
    /approvalTools.*"bash".*tools field/,
  );
  assert.throws(
    () =>
      validateFrontmatter({ name: "x", excludeTools: ["bash"], approvalTools: ["bash"] }, "/x.md"),
    /approvalTools.*"bash".*excludeTools/,
  );
  assert.doesNotThrow(() =>
    validateFrontmatter({ name: "x", tools: ["read"], approvalTools: ["bash"] }, "/x.md"),
  );
});
