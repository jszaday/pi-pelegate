// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: description and promptSnippet ported from list_agents; the listing shows AgentStatus rows and definitions only, without herdsman's presentation state and definition descriptions.

import { Type } from "typebox";
import type { AgentListing } from "../ports/services.ts";
import type { ToolDef, ToolResult } from "../ports/tool.ts";
import { fromOutcome } from "../presentation/format.ts";

const listParameters = Type.Object({}, { additionalProperties: false });

export const listAgents: ToolDef<typeof listParameters> = {
  name: "list_agents",
  label: "list agents",
  description:
    "List the agents you own with their current state, and the agent definitions you may delegate to. When agent model overrides are enabled, the listing also shows the models you may pass. Do not use this for progress polling; results arrive as messages.",
  promptSnippet: "Check the state of agents you own",
  parameters: listParameters,
  async execute(_params, ctx, signal) {
    return fromOutcome(await ctx.services.inspection.listAgents(signal), formatListing);
  },
};

// TODO(s3e-outcome): AgentStatus in src/ports/services.ts has no outcome field, so no row can show
// completed, failed, interrupted or exited. Current behavior: no outcome is rendered. Action for the
// lead: add the field to the frozen port, then render all four values when any row or result carries
// one. Priority P2.
function formatListing(r: AgentListing): ToolResult {
  const lines: string[] = [];
  if (r.agents.length === 0) lines.push("You own no agents. Start one with delegate_agent.");
  else {
    lines.push(`Agents you own (${r.agents.length}):`);
    for (const a of r.agents)
      lines.push(
        `- ${a.label}: definition ${a.definition}, lifecycle ${a.lifecycle}, liveness ${a.liveness}, activity ${a.activity}, terminal ${a.terminalId ?? "none"}.`,
      );
  }
  if (r.definitions.length === 0) lines.push("No agent definitions are available.");
  else {
    lines.push(`Agent definitions (${r.definitions.length}):`);
    for (const d of r.definitions)
      lines.push(
        `- ${d.name} (${d.origin}, ${d.enabled ? "enabled" : "disabled"}${d.model !== undefined ? `, model ${d.model}` : ""})`,
      );
  }
  if (r.models !== undefined)
    lines.push(
      `Models you may pass as \`model\`: ${r.models.length > 0 ? r.models.join(", ") : "none"}.`,
    );
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  return {
    text: lines.join("\n"),
    details: {
      agents: r.agents.map((a) => ({
        label: a.label,
        definition: a.definition,
        lifecycle: a.lifecycle,
        liveness: a.liveness,
        activity: a.activity,
        terminalId: a.terminalId,
      })),
      definitions: r.definitions.map((d) => d.name),
      warnings: r.warnings,
    },
  };
}
