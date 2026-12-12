// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: description, promptSnippet and the delegation, ownership, handoff and unresolved-work guidance ported from list_agents; the guidance is trimmed to the tools in this slice, herdsman's health and generation rules are dropped, and the listing shows AgentStatus rows (with usage) and definitions only.

import { Type } from "typebox";
import type { BackgroundTaskSummary } from "../ports/records.ts";
import type { AgentListing } from "../ports/services.ts";
import type { ToolDef, ToolResult } from "../ports/tool.ts";
import { fromOutcome } from "../presentation/format.ts";
import { formatTaskIds } from "../presentation/background-tasks.ts";
import { usageClause } from "../presentation/usage.ts";

const DELEGATION_GUIDANCE =
  "Delegate bounded execution work when an agent can reasonably own it and delegation is useful. " +
  "Keep work local when it is trivial, inseparable from work you must own, " +
  "otherwise unsuitable for an agent, or delegation would add more coordination than value.";

const EXECUTION_OWNERSHIP_GUIDANCE =
  "Each unresolved unit of work has one executor. Using delegate_agent transfers that assignment's execution ownership to the agent until it resolves. After delegation succeeds, stop executing, inspecting, or analyzing that delegated scope locally; do not assign overlapping work. Continue only concrete, necessary work clearly outside the delegated scope that you still own.";

const HANDOFF_GUIDANCE =
  "When delegating a bounded task, prefer resume_agent if a known exact historical agent session carries substantial context relevant to that task and remains eligible; otherwise use delegate_agent to start fresh from a definition. " +
  "When a result ref is shown, prefer it to the exact session UUID or path. " +
  "Retired sessions cannot be continued while context retirement is enabled. " +
  "If further work is needed, delegate a fresh agent with the prior handoff and relevant files. " +
  "Do not attach or mention agent instruction files such as AGENTS.md, CLAUDE.md, GEMINI.md, or equivalents merely because they exist. Rely on normal instruction discovery by the runtime when it supplies those instructions. Attach such a file only when the task itself requires inspecting, modifying, comparing, or transmitting it, the user explicitly requests it, or required instructions would not otherwise reach the target. " +
  "Skills are separate; attach SKILL.md only when the task needs it and the selected definition does not already provide that skill.";

const UNRESOLVED_GUIDANCE =
  "Use list_agents when fresh agent state is materially needed for a control or recovery decision; do not use it for progress polling. " +
  "Follow current available_tools and revalidation: steer_agent queues a cooperative correction for pi to deliver after the current assistant turn and its tool calls reach a steering boundary; it does not preempt the current operation. interrupt_agent requests cancellation and replacement; acknowledgement is not proof of settlement or continuation. " +
  "Use reply_agent only to answer that agent's exact pending await_owner question. stop_agent abandons an eligible agent and its unfinished assignment. inspect_agent provides bounded live terminal evidence; read_agent_transcript provides bounded persisted conversation and tool evidence. " +
  "When further progress depends only on unresolved agent work, handle required control and continue necessary work you still own, then end the turn without concluding; pelegate delivers results and questions automatically. " +
  "Do not poll or actively wait solely for those agent results. " +
  "A lost agent remains unresolved; its terminal disappearing is not completion. Do not control, close, replace, or infer completion of an agent whose state is unknown. Do not take over an agent's unresolved assignment.";

const listParameters = Type.Object(
  {
    include_finished: Type.Optional(
      Type.Boolean({
        description:
          "Also list finished agents: settled or exited, with their result already delivered to you. They are hidden by default.",
      }),
    ),
  },
  { additionalProperties: false },
);

export const listAgents: ToolDef<typeof listParameters> = {
  name: "list_agents",
  label: "list agents",
  description:
    "List the agents you own with their current state, and the agent definitions you may delegate to. Finished agents (their result already delivered to you) are hidden unless include_finished is true; their terminals close automatically, and resume_agent continues one. When agent model overrides are enabled, the listing also shows the models you may pass. Do not use this for progress polling; results arrive as messages.",
  promptSnippet: "Delegate and coordinate work with owned asynchronous agents",
  promptGuidelines: [
    DELEGATION_GUIDANCE,
    EXECUTION_OWNERSHIP_GUIDANCE,
    HANDOFF_GUIDANCE,
    UNRESOLVED_GUIDANCE,
  ],
  parameters: listParameters,
  async execute(params, ctx, signal) {
    const includeFinished = params.include_finished === true;
    return fromOutcome(
      await ctx.services.inspection.listAgents(signal, includeFinished ? { includeFinished } : {}),
      formatListing,
    );
  },
};

/** `, 2 background tasks running (bg3, bg4)`: what the agent last reported; "" when none. */
function tasksClause(agent: { backgroundTasks?: BackgroundTaskSummary }): string {
  const tasks = agent.backgroundTasks;
  if (!tasks) return "";
  return `, ${tasks.count} background task${tasks.count === 1 ? "" : "s"} running (${formatTaskIds(tasks)})`;
}

// The outcome rule (completed, failed, interrupted, exited) applies only when a result surfaces an
// outcome. AgentStatus has no outcome field, so nothing is rendered here.
function formatListing(r: AgentListing): ToolResult {
  const lines: string[] = [];
  const hidden = r.hiddenFinished ?? 0;
  if (r.agents.length === 0)
    lines.push(
      hidden > 0
        ? "You own no unfinished agents."
        : "You own no agents. Start one with delegate_agent.",
    );
  else {
    lines.push(`Agents you own (${r.agents.length}):`);
    for (const a of r.agents)
      lines.push(
        `- ${a.label}: definition ${a.definition}, lifecycle ${a.lifecycle}, liveness ${a.liveness}, activity ${a.activity}, terminal ${a.terminalId ?? "none"}${usageClause(a)}${tasksClause(a)}.`,
      );
  }
  if (hidden > 0)
    lines.push(
      `${hidden} finished hidden; call list_agents with include_finished: true to see them.`,
    );
  if (r.definitions.length === 0) lines.push("No agent definitions are available.");
  else {
    lines.push(`Agent definitions (${r.definitions.length}):`);
    for (const d of r.definitions)
      lines.push(
        `- ${d.name} (${d.origin}, ${d.enabled ? "enabled" : "disabled"}, harness ${d.harness === "freehand" ? "freehand (experimental)" : d.harness}${d.model !== undefined ? `, model ${d.model}` : ""})`,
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
        ...(a.usage !== undefined ? { usage: a.usage } : {}),
        ...(a.treeUsage !== undefined ? { treeUsage: a.treeUsage } : {}),
        ...(a.backgroundTasks !== undefined ? { backgroundTasks: a.backgroundTasks } : {}),
      })),
      definitions: r.definitions.map((d) => ({ name: d.name, harness: d.harness })),
      hiddenFinished: hidden,
      warnings: r.warnings,
    },
  };
}
