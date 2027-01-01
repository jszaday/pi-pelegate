// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: description, promptSnippet and the delegation, ownership, handoff and unresolved-work guidance ported from list_agents; the guidance is trimmed to the tools in this slice, herdsman's health and generation rules are dropped, and the listing shows AgentStatus rows (with usage) and definitions only.

import { Type } from "typebox";
import type { BackgroundTaskSummary } from "../ports/records.ts";
import type { DefinitionSummary, Harness } from "../ports/definitions.ts";
import type { AgentListing } from "../ports/services.ts";
import type { ToolDef, ToolResult } from "../ports/tool.ts";
import { inlineText } from "../kinds/sender-envelope.ts";
import { fromOutcome, warningLine } from "../presentation/format.ts";
import { approvalClause } from "../presentation/approval.ts";
import { formatTaskIds } from "../presentation/background-tasks.ts";
import { usageClause } from "../presentation/usage.ts";

const DELEGATION_GUIDANCE =
  "Delegate bounded execution work an agent can reasonably own. " +
  "Keep work local when it is trivial, inseparable from work you must own, or would add more coordination than value.";

const EXECUTION_OWNERSHIP_GUIDANCE =
  "Each unresolved unit of work has one executor. delegate_agent transfers execution ownership of that assignment to the agent until it resolves: do not execute, inspect or analyze the delegated scope locally, and do not assign overlapping work. Continue only concrete work clearly outside it that you still own.";

const HANDOFF_GUIDANCE =
  "To continue a bounded task with context from a known earlier agent session that remains eligible, prefer resume_agent; otherwise use delegate_agent. Prefer a shown result ref to a session UUID or path. " +
  "Retired sessions cannot be continued while context retirement is enabled; delegate a fresh agent with the prior handoff and relevant files instead. " +
  "Do not attach or mention agent instruction files such as AGENTS.md, CLAUDE.md, GEMINI.md, or equivalents merely because they exist. Rely on normal instruction discovery by the runtime when it supplies those instructions. Attach such a file only when the task itself requires inspecting, modifying, comparing, or transmitting it, the user explicitly requests it, or required instructions would not otherwise reach the target. " +
  "Attach SKILL.md only when the task needs it and the selected definition does not already provide that skill.";

const UNRESOLVED_GUIDANCE =
  "Use list_agents only when fresh agent state is needed for a control or recovery decision; do not poll with it. " +
  "steer_agent queues a correction the agent receives at its next steering boundary; it does not preempt the current operation. interrupt_agent requests cancellation and replacement; acknowledgement is not proof of settlement or continuation. " +
  "reply_agent answers only that agent's exact pending await_owner question. stop_agent abandons an eligible agent and its unfinished assignment. inspect_agent gives bounded live terminal evidence; read_agent_transcript gives pi agents' saved conversation and tool evidence. " +
  "When progress depends only on unresolved agent work, handle required control and any work you still own, then end the turn without concluding: pelegate delivers results and questions automatically, so do not poll or wait for them. " +
  "A lost agent remains unresolved; its terminal disappearing is not completion. Do not control, close, replace, or infer completion of an agent whose state is unknown, and do not take over an unresolved assignment.";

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
    "List the agents you own with their current state, and the agent definitions you may delegate to. Finished agents (their result already delivered to you) are hidden unless include_finished is true; their terminals close automatically, and resume_agent continues a pi one. When agent model overrides are enabled, the listing also shows the models you may pass.",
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
      (r) => formatListing(r, ctx.clock.now()),
    );
  },
};

/** `pi`, or for `harness: any` the default and the other one: `pi (default; also claude)`. */
function harnessText(d: DefinitionSummary): string {
  if (d.harness !== "any") return d.harness;
  const first = d.defaultHarness ?? "pi";
  const other = first === "pi" ? "claude" : "pi";
  const runs = (harness: Harness) => d.runsOn?.includes(harness) === true;
  return `${first} (default${runs(first) ? "" : ", refused"}; ${runs(other) ? "also" : "not"} ${other})`;
}

/** `, 2 background tasks running (bg3, bg4)`: what the agent last reported; "" when none. */
function tasksClause(agent: { backgroundTasks?: BackgroundTaskSummary }): string {
  const tasks = agent.backgroundTasks;
  if (!tasks) return "";
  return `, ${tasks.count} background task${tasks.count === 1 ? "" : "s"} running (${formatTaskIds(tasks)})`;
}

/** `, context 42%`: the active context fill the agent last reported; "" when unknown. */
function contextClause(agent: { contextPercent?: number }): string {
  return agent.contextPercent === undefined ? "" : `, context ${agent.contextPercent}%`;
}

// The outcome rule (completed, failed, interrupted, exited) applies only when a result surfaces an
// outcome. AgentStatus has no outcome field, so nothing is rendered here.
function formatListing(r: AgentListing, now: number): ToolResult {
  const lines: string[] = [];
  const hidden = r.hiddenFinished ?? 0;
  if (r.agents.length === 0)
    lines.push(
      hidden > 0
        ? "You own no unfinished agents."
        : r.startsNone
          ? "You own no agents."
          : "You own no agents. Start one with delegate_agent.",
    );
  else {
    lines.push(`Agents you own (${r.agents.length}):`);
    for (const a of r.agents)
      lines.push(
        `- ${a.label}: definition ${a.definition}, lifecycle ${a.lifecycle}, liveness ${a.liveness}, activity ${a.activity}, terminal ${a.terminalId ?? "none"}${approvalClause(a, now)}${usageClause(a)}${contextClause(a)}${tasksClause(a)}.`,
      );
  }
  if (hidden > 0)
    lines.push(
      `${hidden} finished hidden; call list_agents with include_finished: true to see them.`,
    );
  if (r.definitions.length === 0) lines.push("No agent definitions are available.");
  else {
    const enabled = r.definitions.filter((d) => d.enabled);
    const disabled = r.definitions.filter((d) => !d.enabled);
    if (enabled.length > 0) lines.push(`Agent definitions (${enabled.length}):`);
    else lines.push("No agent definitions are enabled.");
    for (const d of enabled)
      lines.push(
        `- ${d.name} (${d.origin !== "global" ? `${d.origin}, ` : ""}harness ${harnessText(d)}${d.model !== undefined ? `, model ${d.model}` : ""})`,
      );
    if (disabled.length > 0) lines.push(`Disabled: ${disabled.map((d) => d.name).join(", ")}.`);
  }
  if (r.models !== undefined)
    lines.push(
      `Models you may pass as \`model\`: ${r.models.length > 0 ? `patterns ${r.models.join(", ")} (\`*\` matches any run of characters)` : "any model"}.`,
    );
  else
    lines.push(
      "Model overrides are off: `model` and `thinking` cannot be passed. The user turns them on by setting delegation.allowAgentModelOverrides to true in their global (not project) pelegate settings.",
    );
  lines.push(...r.warnings.map(warningLine));
  return {
    text: lines.map(inlineText).join("\n"),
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
        ...(a.contextPercent !== undefined ? { contextPercent: a.contextPercent } : {}),
        ...(a.backgroundTasks !== undefined ? { backgroundTasks: a.backgroundTasks } : {}),
        ...(a.pendingApproval !== undefined ? { pendingApproval: a.pendingApproval } : {}),
      })),
      definitions: r.definitions.map((d) => ({
        name: d.name,
        harness: d.harness,
        ...(d.runsOn === undefined ? {} : { runsOn: d.runsOn }),
      })),
      hiddenFinished: hidden,
      warnings: r.warnings,
    },
  };
}
