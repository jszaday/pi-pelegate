// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: rewritten for pelegate's definition catalog and frontmatter port.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import {
  approvalToolNames,
  approvalWildcardProblem,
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
  expandApprovalTools,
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
    ["systemPromptMode", "prepend", /systemPromptMode.*must be append or replace/],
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

// -- approvalTools: ["*"] (#377) -------------------------------------------------------------------

const expand = (
  frontmatter: DefinitionFrontmatter,
  held: readonly string[],
  { gated = [], required = [] }: { gated?: readonly string[]; required?: readonly string[] } = {},
) => {
  const { definition, expansion } = expandApprovalTools(def(frontmatter), {
    ownerTools: () => ({ held, gated }),
    requiredTools: required,
  });
  return { tools: definition.frontmatter.approvalTools, expansion };
};

test('approvalTools "*": gates what the owner holds and the child is not granted', () => {
  const held = ["read", "bash", "edit", "mcp__db__query", "await_x"];
  const table: [DefinitionFrontmatter, string[]][] = [
    [{ tools: ["read"] }, ["bash", "edit", "mcp__db__query", "await_x"]],
    [{ tools: ["read, bash"] }, ["edit", "mcp__db__query", "await_x"]],
    [{ tools: [] }, held],
    [{ tools: ["read", "mcp__db__*"] }, ["bash", "edit", "await_x"]],
    [{ tools: ["read"], excludeTools: ["mcp__*", "edit"] }, ["bash", "await_x"]],
    [{ tools: ["*"] }, []],
  ];
  for (const [frontmatter, want] of table)
    assert.deepEqual(
      expand({ ...frontmatter, approvalTools: ["*"] }, held).tools,
      want,
      JSON.stringify(frontmatter),
    );
  assert.deepEqual(
    expand({ tools: ["read"], approvalTools: ["*"] }, held, { required: ["await_x"] }).tools,
    ["bash", "edit", "mcp__db__query"],
    "a required tool is granted",
  );
});

test('approvalTools "*": named entries stay gated, "-name" keeps a tool out', () => {
  const frontmatter = { tools: ["read"], approvalTools: ["*", "deploy", "-bash"] };
  assert.deepEqual(expand(frontmatter, ["read", "bash", "edit"]).tools, ["deploy", "edit"]);
  // A named tool the owner also holds is gated once; one it needs approval for is reported.
  for (const gated of [[], ["bash"]] as string[][])
    assert.deepEqual(
      expand({ tools: ["read"], approvalTools: ["*", "bash"] }, ["bash", "edit"], { gated }),
      {
        tools: ["bash", "edit"],
        expansion: { gated: ["bash", "edit"], ownerGated: gated, unusable: [] },
      },
    );
  // noTools and noBuiltinTools take grants away; they do not exclude.
  assert.deepEqual(
    expand({ noTools: true, noBuiltinTools: true, tools: [], approvalTools: ["*"] }, ["bash"])
      .tools,
    ["bash"],
  );
  // "-name" in tools only ungrants; it is not an exclusion.
  const ungranted = composeFrontmatter(
    undefined,
    { tools: ["read", "-bash"], approvalTools: ["*"] },
    "x",
  );
  assert.deepEqual(expand(ungranted, ["bash"]).tools, ["bash"]);
});

test('approvalTools "*": a tool the owner holds only behind approval is gated too, and reported', () => {
  const frontmatter = { tools: ["read"], approvalTools: ["*"] };
  assert.deepEqual(expand(frontmatter, ["read", "bash", "edit"], { gated: ["bash", "other"] }), {
    tools: ["bash", "edit"],
    expansion: { gated: ["bash", "edit"], ownerGated: ["bash"], unusable: [] },
  });
});

test('approvalTools "*": owner tool names that cannot be passed on are skipped and reported', () => {
  const odd = ["a,b", "a b", "a*", "+a", "-a"];
  const { tools, expansion } = expand({ tools: [], approvalTools: ["*"] }, [...odd, "ok"]);
  assert.deepEqual(tools, ["ok"]);
  assert.deepEqual(expansion?.unusable, odd);
});

test('approvalTools without "*": the definition is returned as is and the owner is not asked', () => {
  for (const approvalTools of [undefined, [], ["bash"]]) {
    const definition = def(approvalTools ? { approvalTools } : {});
    const out = expandApprovalTools(definition, {
      ownerTools: () => assert.fail("asked for the owner's tools"),
      requiredTools: [],
    });
    assert.equal(out.definition, definition);
    assert.equal(out.expansion, undefined);
  }
});

test("approvalTools \"*\": refused when the child's grant or the owner's tools cannot be listed", () => {
  for (const tools of [undefined, ["+read"], ["-bash"]])
    assert.throws(
      () => expand({ ...(tools ? { tools } : {}), approvalTools: ["*"] }, ["bash"]),
      /approvalTools: "\*".*cannot be listed.*List the granted tools by plain name in tools/,
    );
  assert.throws(
    () =>
      expandApprovalTools(def({ tools: ["read"], approvalTools: ["*"] }), {
        ownerTools: () => undefined,
        requiredTools: [],
      }),
    /owner \(a Claude Code session\) cannot list its tools.*Name the gated tools/,
  );
  // At the depth limit an emptied tools list is still explicit.
  const leaf = asLeaf(def({ tools: ["delegate_agent"], agents: ["y"], approvalTools: ["*"] }));
  assert.equal(approvalWildcardProblem(leaf), undefined);
});

test('approvalTools "*": overlays add, narrow and remove it, whatever the entry order', () => {
  const table: [base: string[] | undefined, override: string[], want: string[]][] = [
    [undefined, ["*", "-bash"], ["*", "-bash"]],
    [undefined, ["-bash", "*"], ["*", "-bash"]],
    [["edit"], ["+*"], ["*", "edit"]],
    [["edit"], ["-bash", "+*"], ["*", "edit", "-bash"]],
    [["edit"], ["+*", "-bash"], ["*", "edit", "-bash"]],
    [["*"], ["-bash"], ["*", "-bash"]],
    [["*"], ["- bash"], ["*", "-bash"]],
    [["*"], [" -bash "], ["*", "-bash"]],
    [["*", "bash"], ["-bash"], ["*", "-bash"]],
    [["*", "-bash"], ["-edit"], ["*", "-bash", "-edit"]],
    [["*", "-bash"], ["+bash"], ["*", "bash"]],
    [["*", "-bash"], ["*"], ["*"]],
    [["*", "-bash"], ["edit"], ["edit"]],
    [["*", "edit", "-bash"], ["-*"], ["edit"]],
    [["*", "-bash"], ["-*", "+*"], ["*"]],
    [["*"], ["-*", "-bash"], []],
    [["*"], [], []],
  ];
  for (const [base, override, want] of table) {
    const composed = composeFrontmatter(
      base && { approvalTools: base },
      { approvalTools: override },
      "x",
    );
    assert.deepEqual(composed.approvalTools, want, JSON.stringify([base, override]));
    // A composed list is composed again by the next layer and read again at launch.
    assert.deepEqual(composeFrontmatter(composed, {}, "x").approvalTools, want);
    assert.deepEqual(composeFrontmatter(undefined, composed, "x").approvalTools, want);
  }
});

test('approvalTools "*": the only wildcard, and it never conflicts with tools or excludeTools', () => {
  for (const good of [["*"], ["+*"], ["-*"], ["*", "-bash"]])
    validateFrontmatter({ name: "x", tools: ["*"], approvalTools: good }, "/x.md");
  for (const bad of ["mcp__x__*", "-mcp__x__*", "**", "+-bash"])
    assert.throws(
      () => validateFrontmatter({ name: "x", approvalTools: [bad] }, "/x.md"),
      /not an exact tool name.*use excludeTools/,
      bad,
    );
  assert.throws(
    () =>
      validateFrontmatter({ name: "x", tools: ["bash"], approvalTools: ["*", "bash"] }, "/x.md"),
    /"bash" is also granted/,
    "a named entry beside it is still checked",
  );
});
