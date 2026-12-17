// The pi side of owner approval for gated tool calls (#235; docs/design-tool-approval.md).
//
// Decisions:
// - The gate is pi's `tool_call` hook: pi awaits it with no timeout, and a block's reason becomes
//   the tool's error result the model sees. Approval returns nothing, so pi runs the real tool with
//   the original input and its result, streaming and abort behave as for a granted call.
// - Fail closed: a gated name is blocked, with the cause, whenever the approval service is not
//   there (not started yet, stopped, never built). The names come from the launch contract and are
//   known when the extension factory runs, so no gated call can slip in before the session starts.
// - The input is snapshotted before the hold. If it changed when the owner's approval arrives
//   (another handler mutated it), the call is blocked. This catches a change made during the hold; a tool_call handler registered after ours runs later and could still change the input (residual, pi exposes no later point).
// - With no gated names the handler is not registered at all.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ToolApprovalGate } from "@jszaday/pelegate/ports/approval";

/** The part of pi's ExtensionAPI this adapter uses; narrow so tests can fake it. */
export type PiApprovalHost = Pick<ExtensionAPI, "on">;

/** Registers the gate for `names`; `gate` is read at call time (the service starts in `session_start`). */
export function installToolApprovalGate(
  pi: PiApprovalHost,
  names: readonly string[],
  gate: () => ToolApprovalGate | undefined,
): void {
  if (names.length === 0) return;
  const gated = new Set(names);
  pi.on("tool_call", async (event, ctx) => {
    if (!gated.has(event.toolName)) return undefined;
    const service = gate();
    if (!service)
      return {
        block: true,
        reason: `The call to ${event.toolName} was not run: it needs the owner's approval, but this agent's approval service is not running (it has not finished starting, or it stopped). Wait for the assignment to start; if this repeats, ask your owner to restart you.`,
      };
    const snapshot = JSON.stringify(event.input);
    const verdict = await service.hold(
      { toolName: event.toolName, input: structuredClone(event.input) as Record<string, unknown> },
      ctx.signal,
    );
    if (!verdict.allow) return { block: true, reason: verdict.reason };
    if (JSON.stringify(event.input) !== snapshot)
      return {
        block: true,
        reason: `The call to ${event.toolName} was not run: its arguments changed after the owner approved them (another extension edited them), so the approval no longer covers what would run. Call it again.`,
      };
    return undefined;
  });
}
