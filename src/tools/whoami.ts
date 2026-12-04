import { Type } from "typebox";
import type { ToolContext, ToolDef, ToolResult } from "../ports/tool.ts";

const parameters = Type.Object({}, { additionalProperties: false });

// Known gap (the coordinator ledgers it as `whoami-leaf`, P2): whoami is registered with the owner
// tools, so a child at `delegation.maxAgentDepth` (which registers only CHILD_TOOLS, see runtime/child-root.ts) does
// not get it until the child root adds it for leaves. Current behavior: owners and delegating
// children have it; the startup line in the request (child-text.ts) still gives a leaf its label.

/** Own identity, in the form other sessions use to address this one. Reads only `ctx.identity`. */
export function describeSelf(ctx: ToolContext): ToolResult {
  const { identity, settings } = ctx;
  const child = identity.child;
  const isChild = identity.role === "child";
  const peerId =
    !isChild && settings.peers.enabled && identity.terminalId !== undefined
      ? identity.sessionId
      : undefined;
  const lines = [
    isChild
      ? `You are a child agent at depth ${identity.depth}.`
      : "You are a top-level session (depth 0).",
  ];
  if (child) {
    lines.push(
      `Label: ${child.label}`,
      `Definition: ${child.definition}`,
      `Run id: ${child.runId}`,
      `Owner session: ${child.ownerSessionId}`,
    );
  }
  if (peerId !== undefined) lines.push(`Peer id: ${peerId}`);
  lines.push(
    `Terminal: ${identity.terminalId ?? "none (not running inside hc)"}`,
    `pi session id: ${identity.sessionId}`,
    `pi session file: ${identity.sessionFile ?? "none yet"}`,
    `Scope id: ${identity.scopeId}`,
    `Working directory: ${identity.cwd}`,
  );
  if (child) lines.push(`Your owner addresses you as "${child.label}".`);
  else if (peerId !== undefined) lines.push(`Peers message you with message_peer peer=${peerId}.`);
  else
    lines.push(
      "Peers cannot message you: peers need peers.enabled and a pi session running inside an hc terminal.",
    );
  return {
    text: lines.join("\n"),
    details: {
      role: isChild ? "child" : "top-level",
      depth: identity.depth,
      ...(child
        ? {
            label: child.label,
            definition: child.definition,
            runId: child.runId,
            ownerSessionId: child.ownerSessionId,
          }
        : {}),
      ...(peerId !== undefined ? { peerId } : {}),
      ...(identity.terminalId !== undefined ? { terminalId: identity.terminalId } : {}),
      sessionId: identity.sessionId,
      ...(identity.sessionFile !== undefined ? { sessionFile: identity.sessionFile } : {}),
      scopeId: identity.scopeId,
      cwd: identity.cwd,
    },
  };
}

export const whoami: ToolDef<typeof parameters> = {
  name: "whoami",
  label: "who am I",
  description:
    "Report this session's own identity: role and depth, label and run id (for a child), peer id (for a top-level session), owner session, hc terminal, pi session id and file, and scope id, plus how others address you. Use it to give others your id instead of describing yourself.",
  promptSnippet: "Get your own id and how others address you",
  promptGuidelines: [
    "When another agent or session needs to reach you, call whoami and give your id or label; do not describe yourself by task or directory.",
  ],
  parameters,
  async execute(_params, ctx) {
    return describeSelf(ctx);
  },
};
