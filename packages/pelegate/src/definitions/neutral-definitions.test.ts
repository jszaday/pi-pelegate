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
  assert.match(problemsOf({ tools: ["ls"] }), /Write find, which lists files, or remove ls\.$/u);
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
