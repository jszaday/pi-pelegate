import assert from "node:assert/strict";
import test from "node:test";
import { gateInput } from "@jszaday/pelegate/testing/stub-services";
import type { ToolDef } from "@jszaday/pelegate/ports/tool";
import { COMMON_TOOLS } from "@jszaday/pelegate/tools/common-registry";
import { TOOLS } from "@jszaday/pelegate/tools/registry";

// The static tool surface (#103): everything the model reads on every request, whatever it does.
// A new description or guideline that grows it must raise this ceiling deliberately.
const SURFACE_BUDGET = 13_450; // raised from 13_300 for delegate_agent's harness (#472)

const gate = gateInput();
const all: readonly ToolDef[] = [...TOOLS, ...COMMON_TOOLS];
const visible = (tools: readonly ToolDef[]) => tools.filter((t) => t.enabled?.(gate) ?? true);

function schemaOf(t: ToolDef): unknown {
  return typeof t.parameters === "function" ? t.parameters(gate) : t.parameters;
}

/** Characters of name, description, snippet and schema per tool, plus each distinct guideline once. */
function surfaceSize(tools: readonly ToolDef[]): number {
  const guidelines = new Set<string>();
  let total = 0;
  for (const t of visible(tools)) {
    total +=
      t.name.length +
      t.description.length +
      (t.promptSnippet?.length ?? 0) +
      JSON.stringify(schemaOf(t)).length;
    for (const g of t.promptGuidelines ?? []) guidelines.add(g);
  }
  for (const g of guidelines) total += g.length;
  return total;
}

test("tool surface: stays within the static character budget", () => {
  assert.ok(surfaceSize(all) <= SURFACE_BUDGET, `surface is ${surfaceSize(all)} characters`);
});

test("tool surface: negative control, a doubled surface exceeds the budget", () => {
  const doubled = all.map((t) => ({
    ...t,
    promptGuidelines: [...(t.promptGuidelines ?? []), t.description],
  }));
  assert.ok(
    surfaceSize([...all, ...doubled.map((t) => ({ ...t, name: t.name + "_2" }))]) > SURFACE_BUDGET,
  );
});

function doNotPollMentions(tools: readonly ToolDef[]): string[] {
  const hits: string[] = [];
  for (const t of visible(tools)) {
    const texts = [t.description, t.promptSnippet ?? "", ...(t.promptGuidelines ?? [])];
    for (const text of texts)
      if (/do not poll|not (?:use [\w ]+ )?for progress polling/i.test(text)) hits.push(t.name);
  }
  return [...new Set(hits)].sort();
}

test("tool surface: 'do not poll' is stated once in delegate_agent and once in list_agents guidance", () => {
  assert.deepEqual(doNotPollMentions(all), ["delegate_agent", "list_agents"]);
  const listAgents = all.find((t) => t.name === "list_agents");
  assert.ok(listAgents?.promptGuidelines?.some((g) => /do not poll/.test(g)));
  const delegate = all.find((t) => t.name === "delegate_agent");
  assert.match(delegate?.description ?? "", /do not poll/);
});

test("tool surface: negative control, the poll check sees a repeat in a description", () => {
  const repeated = {
    ...all.find((t) => t.name === "message_peer")!,
    description: "Send. Do not poll.",
  };
  assert.ok(doNotPollMentions([repeated as ToolDef]).includes("message_peer"));
});

test("tool surface: the files parameter carries one array-level description and none per item", () => {
  const withFiles = visible(all).filter(
    (t) => "files" in ((schemaOf(t) as { properties: object }).properties ?? {}),
  );
  assert.deepEqual(withFiles.map((t) => t.name).sort(), [
    "delegate_agent",
    "interrupt_agent",
    "reply_agent",
    "resume_agent",
    "steer_agent",
  ]);
  for (const t of withFiles) {
    const files = (
      schemaOf(t) as { properties: Record<string, { description?: string; items: object }> }
    ).properties["files"]!;
    assert.match(files.description ?? "", /result:<label>#<n>/, t.name);
    assert.equal("description" in files.items, false, t.name);
  }
});
