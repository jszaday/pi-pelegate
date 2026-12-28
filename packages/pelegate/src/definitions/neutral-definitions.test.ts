import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import { composeFrontmatter, composeRemovals } from "./agent-definitions.ts";
import { CLAUDE_TOOLS } from "./claude-launch-args.ts";
import { NOT_SHARED_TOOLS, SHARED_TOOLS, translateNeutral } from "./neutral-definitions.ts";

/** A definition composed from a base file and its overrides, as the catalog composes it. */
function compose(...layers: Partial<DefinitionFrontmatter>[]): AgentDefinition {
  let composed: AgentDefinition | undefined;
  for (const layer of layers) {
    const override = { name: "n", ...layer };
    composed = {
      name: "n",
      path: "/n.md",
      origin: "global",
      body: "",
      frontmatter: composeFrontmatter(composed?.frontmatter, override, "n"),
      removals: composeRemovals(composed, override),
    };
  }
  return composed!;
}

const neutral = (...layers: Partial<DefinitionFrontmatter>[]) => {
  const [base, ...rest] = layers;
  return translateNeutral(compose({ harness: "any", ...base }, ...rest), "pi");
};

function problemsOf(...layers: Partial<DefinitionFrontmatter>[]): string {
  const result = neutral(...layers);
  assert.ok("problems" in result, `expected a refusal of ${JSON.stringify(layers)}`);
  return result.problems.join("\n");
}

function translated(...layers: Partial<DefinitionFrontmatter>[]): DefinitionFrontmatter {
  const result = neutral(...layers);
  assert.ok("definition" in result, JSON.stringify(result));
  return result.definition.frontmatter;
}

test("a definition of one harness is returned as it is", () => {
  for (const harness of [undefined, "pi", "claude"] as const) {
    const definition = compose({ ...(harness ? { harness } : {}), tools: ["ls", "-x"] });
    const result = translateNeutral(definition, "claude");
    assert.ok("definition" in result);
    assert.equal(result.definition, definition);
  }
});

test("a neutral definition becomes a pi definition with the same names", () => {
  const frontmatter = translated({
    tools: [...SHARED_TOOLS.keys()],
    model: "openrouter/anthropic/claude-sonnet-5-6",
    excludeTools: ["delegate_agent"],
  });
  assert.equal(frontmatter.harness, "pi");
  assert.deepEqual(frontmatter.tools, ["read", "bash", "edit", "write", "grep", "find"]);
  assert.equal(translated({ tools: [] }).harness, "pi");
  translated({ tools: ["read"], approvalTools: ["bash"], noTools: false, noBuiltinTools: false });
});

test("tools is required, as plain names or []", () => {
  assert.match(problemsOf({}), /field tools .*it is required/u);
  assert.match(problemsOf({ tools: ["+read"] }), /need a list beneath/u);
  assert.match(problemsOf({ tools: ["-bash"] }), /need a list beneath/u);
  assert.match(problemsOf({}, { tools: ["+read"] }), /need a list beneath/u);
  // With a list beneath, an edit is applied and judged by its name only.
  assert.deepEqual(translated({ tools: ["read"] }, { tools: ["+grep"] }).tools, ["read", "grep"]);
});

test("noTools and noBuiltinTools are refused", () => {
  assert.match(problemsOf({ tools: [], noTools: true }), /field noTools/u);
  assert.match(problemsOf({ tools: [], noBuiltinTools: true }), /field noBuiltinTools/u);
});

test("only shared names are taken, one per entry", () => {
  assert.match(problemsOf({ tools: ["read", "ls"] }), /"ls".*Write find/u);
  assert.match(problemsOf({ tools: ["Read"] }), /"Read".*Write read/u);
  assert.match(problemsOf({ tools: ["Glob"] }), /Write find/u);
  assert.match(problemsOf({ tools: ["mcp__*"] }), /wildcard/u);
  assert.match(problemsOf({ tools: ["read, bash"] }), /one name per entry/u);
  assert.match(
    problemsOf({ tools: [], excludeTools: ["WebFetch"] }),
    /field excludeTools .*WebFetch/u,
  );
  assert.match(problemsOf({ tools: [], approvalTools: ["ls"] }), /field approvalTools .*"ls"/u);
  assert.match(
    problemsOf({ tools: [], approvalTools: ["delegate_agent"] }),
    /field approvalTools .*delegate_agent/u,
  );
  translated({ tools: ["delegate_agent"], excludeTools: ["delegate_agent"] });
});

test("a -name edit of a name that is not shared is refused in all three lists", () => {
  assert.match(problemsOf({ tools: ["read"] }, { tools: ["-Bash"] }), /field tools .*"Bash"/u);
  assert.match(
    problemsOf({ tools: ["read"] }, { excludeTools: ["-ls"] }),
    /field excludeTools .*"ls"/u,
  );
  assert.match(
    problemsOf({ tools: ["read"] }, { approvalTools: ["-Bash"] }),
    /field approvalTools .*"Bash"/u,
  );
  translated({ tools: ["read", "bash"] }, { tools: ["-bash"] });
  // A plain list replaces the edits and the names with it.
  translated({ tools: ["read"] }, { tools: ["-ls"] }, { tools: ["read"] });
});

test("a refusal ends with a fix, and a removal's fix never grants a tool", () => {
  assert.match(
    problemsOf({ tools: ["ls"] }),
    /Write find, which lists files, add ls to piTools, or remove ls\.$/u,
  );
  assert.match(problemsOf({ tools: ["powershell"] }), /Write bash, or remove powershell\.$/u);
  for (const name of NOT_SHARED_TOOLS.keys())
    assert.match(problemsOf({ tools: [name] }), /(Remove it|or remove \w+)\.$/iu, name);
  for (const layers of [
    [{ tools: [], excludeTools: ["ls"] }],
    [{ tools: ["read", "ls"] }, { tools: ["-ls"] }],
    [{ tools: ["read"] }, { approvalTools: ["-ls"] }],
    [{ tools: [], excludeTools: ["nothing"] }],
  ]) {
    const problem = problemsOf(...layers);
    assert.match(problem, /Remove that entry\.$/u);
    assert.doesNotMatch(problem, /Write|Use /u);
  }
});

test('"-*" in approvalTools is to be dropped', () => {
  const problem = problemsOf(
    { tools: [], approvalTools: ["*"] },
    { approvalTools: ["-*", "write"] },
  );
  assert.match(problem, /Drop -\*\.$/u);
  assert.equal(problem.split("\n").length, 1);
});

test("a comma-joined edit is applied as in a pi definition", () => {
  const frontmatter = translated({ tools: ["read", "bash", "edit"] }, { tools: ["-edit,-bash"] });
  assert.deepEqual(frontmatter.tools, ["read"]);
  // Each name of the edit is still judged.
  assert.match(problemsOf({ tools: ["read"] }, { tools: ["-read,-ls"] }), /"ls"/u);
});

test('approvalTools "*" is refused', () => {
  assert.match(problemsOf({ tools: [], approvalTools: ["*"] }), /every tool the owner holds/u);
});

test("model is provider/id without a thinking ending", () => {
  for (const model of ["sonnet", "claude-sonnet-5-6", "anthropic/x:high", "anthropic/", "/x"])
    assert.match(problemsOf({ tools: [], model }), /field model/u, model);
  translated({ tools: [], model: "openrouter/meta/llama:free" });
  translated({ tools: [] });
});

test("the delegation decision is taken from the composed definition", () => {
  assert.deepEqual(translated({ tools: ["read"], agents: ["a"] }).agents, ["a"]);
  for (const layer of [{ tools: [] }, { tools: ["read"], excludeTools: ["delegate_agent"] }])
    assert.equal(translated({ ...layer, agents: ["a"] }).agents, undefined, JSON.stringify(layer));
});

test("a definition that may not delegate loses agents on either harness", () => {
  for (const harness of ["pi", "claude"] as const) {
    const result = translateNeutral(compose({ harness: "any", tools: [], agents: ["a"] }), harness);
    assert.ok("definition" in result);
    assert.equal(result.definition.frontmatter.agents, undefined, harness);
  }
});

test("every shared name maps to a tool pelegate knows in Claude Code, apart from the others", () => {
  for (const [shared, claude] of SHARED_TOOLS) {
    assert.ok(CLAUDE_TOOLS.includes(claude), claude);
    assert.equal(NOT_SHARED_TOOLS.has(shared), false, shared);
  }
});

// -- tools for one harness (piTools, claudeTools) --------------------------------------------------

const onBoth = (...layers: Partial<DefinitionFrontmatter>[]) =>
  (["pi", "claude"] as const).map((harness) => {
    const [base, ...rest] = layers;
    const result = translateNeutral(compose({ harness: "any", ...base }, ...rest), harness, "pg_");
    assert.ok("definition" in result, JSON.stringify(result));
    return result.definition;
  });

test("extra tools are granted on their own harness only, by exact name", () => {
  const [pi, claude] = onBoth({
    tools: ["read"],
    piTools: ["ls", "mcp__srv__look"],
    claudeTools: ["WebFetch"],
  });
  assert.deepEqual(pi!.frontmatter.tools, ["read", "ls", "mcp__srv__look"]);
  assert.deepEqual(pi!.extraTools, ["ls", "mcp__srv__look"]);
  assert.deepEqual(claude!.frontmatter.tools, ["Read", "WebFetch"]);
  assert.equal(claude!.extraTools, undefined);
  for (const definition of [pi!, claude!]) {
    assert.equal("piTools" in definition.frontmatter, false);
    assert.equal("claudeTools" in definition.frontmatter, false);
  }
  const [plain] = onBoth({ tools: ["read"], piTools: [], claudeTools: [] });
  assert.deepEqual(plain!.frontmatter.tools, ["read"]);
  assert.equal(plain!.extraTools, undefined);
});

test("shared tools, wildcards and pelegate's own tools are refused in both fields", () => {
  for (const field of ["piTools", "claudeTools"] as const) {
    const refused = (name: string) => problemsOf({ tools: [], [field]: [name] });
    for (const name of ["read", "Bash", "find", "Glob"])
      assert.match(refused(name), /is the shared tool \w+.*in tools instead/u, `${field} ${name}`);
    for (const name of ["*", "mcp__*", "Web*"])
      assert.match(refused(name), /is a wildcard/u, `${field} ${name}`);
    for (const name of ["a,b", "a b"])
      assert.match(refused(name), /not one exact tool name/u, `${field} ${name}`);
    for (const name of ["await_owner", "delegate_agent", "mcp__pelegate__whoami"])
      assert.match(refused(name), /pelegate's own tool/u, `${field} ${name}`);
  }
  // The registered name under tools.namePrefix is pelegate's own too.
  const prefixed = translateNeutral(
    compose({ harness: "any", tools: [], piTools: ["pg_await_owner"] }),
    "pi",
    "pg_",
  );
  assert.ok("problems" in prefixed);
  assert.match(prefixed.problems.join(), /pelegate's own tool/u);
});

test("claudeTools is checked against the Claude Code tools, on either harness", () => {
  assert.match(problemsOf({ tools: [], claudeTools: ["WebFetchh"] }), /field claudeTools .*not a/u);
  assert.match(problemsOf({ tools: [], claudeTools: ["webfetch"] }), /Write WebFetch/u);
  assert.match(problemsOf({ tools: [], claudeTools: ["mcp__s__t"] }), /field claudeTools /u);
  // piTools names are checked by the child: pi's extensions cannot be listed here.
  translated({ tools: [], piTools: ["WebFetchh", "ls", "powershell"] });
});

test("-name in an extra list is applied, and refused when it removes nothing", () => {
  const base = { tools: ["read"], piTools: ["ls", "todo"], claudeTools: ["WebFetch"] };
  const [pi, claude] = onBoth(base, { piTools: ["-ls", "+look"], claudeTools: ["-WebFetch"] });
  assert.deepEqual(pi!.frontmatter.tools, ["read", "todo", "look"]);
  assert.deepEqual(claude!.frontmatter.tools, ["Read"]);
  assert.match(problemsOf(base, { piTools: ["-lss"] }), /field piTools .*"-lss" removes nothing/u);
  assert.match(problemsOf(base, { claudeTools: ["-webfetch"] }), /removes nothing/u);
  assert.match(problemsOf({ tools: [], piTools: ["-ls"] }), /removes nothing/u);
  // A later layer that replaces the list, or adds the name back, settles it.
  translated(base, { piTools: ["-lss"] }, { piTools: ["ls"] });
  translated(base, { piTools: ["-lss"] }, { piTools: ["+lss"] });
});

test("a value that is not a list of names refuses the launch and leaves the file valid", () => {
  for (const piTools of ["ls", [1], [""], null] as unknown as string[][])
    assert.match(problemsOf({ tools: [], piTools }), /must be a list of tool names/u);
  assert.match(
    problemsOf({ tools: [], piTools: "ls" as unknown as string[] }, { piTools: ["+todo"] }),
    /must be a list of tool names/u,
  );
});

test("a definition of one harness refuses extra tools, unless the list is empty", () => {
  for (const harness of [undefined, "pi", "claude"] as const)
    for (const field of ["piTools", "claudeTools"] as const) {
      const of = (value: string[]) =>
        translateNeutral(compose({ ...(harness ? { harness } : {}), [field]: value }), "pi");
      const refused = of(["WebFetch"]);
      assert.ok("problems" in refused, `${harness} ${field}`);
      assert.match(refused.problems.join(), new RegExp(`field ${field}: .*harness any`, "u"));
      assert.ok("definition" in of([]), `${harness} ${field}`);
    }
  // An override that pins the harness empties the list it cannot delete.
  const pinned = compose(
    { harness: "any", tools: [], claudeTools: ["WebFetch"] },
    { harness: "pi", claudeTools: [] },
  );
  assert.ok("definition" in translateNeutral(pinned, "pi"));
});

test("taking bash away takes the harness's other shells, whichever field granted them", () => {
  const base = {
    tools: ["read", "bash"],
    piTools: ["powershell", "ls"],
    claudeTools: ["PowerShell", "Monitor", "WebFetch"],
  };
  for (const override of [{ excludeTools: ["bash"] }, { tools: ["-bash"] }]) {
    const [pi, claude] = onBoth(base, override);
    const what = JSON.stringify(override);
    assert.equal(pi!.frontmatter.tools!.includes("powershell"), false, what);
    assert.deepEqual(pi!.extraTools, ["ls"], what);
    assert.equal(
      claude!.frontmatter.tools!.some((t) => t === "PowerShell" || t === "Monitor"),
      false,
      what,
    );
    assert.ok(claude!.frontmatter.tools!.includes("WebFetch"), what);
  }
  const [pi, claude] = onBoth(base);
  assert.ok(pi!.frontmatter.tools!.includes("powershell"));
  assert.ok(claude!.frontmatter.tools!.includes("Monitor"));
  // Leaving bash out of the list takes nothing away.
  assert.ok(onBoth({ tools: [], piTools: ["powershell"] })[0]!.extraTools!.includes("powershell"));
});

test("powershell beside a bash that needs approval is refused", () => {
  assert.match(
    problemsOf({ tools: [], approvalTools: ["bash"], piTools: ["powershell"] }),
    /field piTools .*bash needs approval/u,
  );
  translated({ tools: [], approvalTools: ["write"], piTools: ["powershell"] });
});

test("an extra tool does not change whether the child may delegate", () => {
  const [pi, claude] = onBoth({
    tools: [],
    agents: ["a"],
    piTools: ["ls"],
    claudeTools: ["WebFetch"],
  });
  assert.equal(pi!.frontmatter.agents, undefined);
  assert.equal(claude!.frontmatter.agents, undefined);
});

test("a file that replaces tools drops the extra tools beneath it", () => {
  const base = { tools: ["read", "bash"], piTools: ["ls"], claudeTools: ["WebFetch"] };
  const tools = (...layers: Partial<DefinitionFrontmatter>[]) =>
    onBoth(...layers).map((definition) => definition.frontmatter.tools);
  assert.deepEqual(tools(base, { tools: [] }), [[], []]);
  assert.deepEqual(tools(base, { tools: ["read"] }), [["read"], ["Read"]]);
  // Its own extras, and those of a file above, apply.
  assert.deepEqual(tools(base, { tools: [], piTools: ["todo"] }), [["todo"], []]);
  assert.deepEqual(tools(base, { tools: [], piTools: ["+todo"] }), [["todo"], []]);
  assert.deepEqual(tools(base, { tools: [] }, { claudeTools: ["WebSearch"] }), [[], ["WebSearch"]]);
  // An edit of tools keeps them.
  assert.deepEqual(tools(base, { tools: ["-read"] }), [
    ["bash", "ls"],
    ["Bash", "WebFetch"],
  ]);
  // A later "-bash" then a new list does not bring powershell back.
  const shells = { ...base, piTools: ["powershell"], claudeTools: ["Monitor"] };
  assert.deepEqual(tools(shells, { tools: ["-bash"] }, { tools: ["read", "edit"] }), [
    ["read", "edit"],
    ["Read", "Edit"],
  ]);
  // Removing again what the new list dropped is no mistake; a name never there still is.
  translated(base, { tools: [] }, { piTools: ["-ls"] });
  translated(base, { tools: [], piTools: ["-ls"] });
  assert.match(problemsOf(base, { tools: [] }, { piTools: ["-lss"] }), /removes nothing/u);
});

test("two layers may remove the same extra tool", () => {
  const base = { tools: ["read", "bash"], piTools: ["ls"], claudeTools: ["WebFetch"] };
  translated(base, { piTools: ["-ls"] }, { piTools: ["-ls"] });
  translated(base, { claudeTools: ["-WebFetch"] }, { claudeTools: ["-WebFetch"] });
});

test("plain tool lists record a repeated removal as matching nothing", () => {
  // The record is what keeps the deny rule of a Claude Code definition and refuses an unknown name.
  for (const name of ["mine", "mcp__s"]) {
    const twice = compose(
      { tools: ["read", name] },
      { tools: [`-${name}`] },
      { tools: [`-${name}`] },
    );
    assert.deepEqual(twice.removals, [{ field: "tools", name, matched: false }]);
  }
});

test("a claudeTools tool that waits for a person is refused in its own field", () => {
  assert.match(
    problemsOf({ tools: [], claudeTools: ["AskUserQuestion"] }),
    /field claudeTools .*waits for a person/u,
  );
});
