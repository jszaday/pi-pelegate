// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: message_peer description and guidance reduced to local hc peers addressed by session id or unique name; herdsman's targets, roles, files, correspondences and remote transport are dropped.

import { Type } from "typebox";
import type { PeerMessageReceipt, PeerMessageRequest } from "../ports/services.ts";
import type { ToolDef, ToolResult } from "../ports/tool.ts";
import { fromOutcome, invalidParameter } from "../presentation/format.ts";
import { PEER_GUIDANCE, peersToolEnabled } from "./list-peers.ts";

const messageParameters = Type.Object(
  {
    peer: Type.String({
      minLength: 1,
      description: "Exact session id from list_peers, or a peer name that is unique among them.",
    }),
    message: Type.String({
      minLength: 1,
      description:
        "The full text the peer needs. State it completely: the peer does not see your conversation.",
    }),
  },
  { additionalProperties: false },
);

export const messagePeer: ToolDef<typeof messageParameters> = {
  name: "message_peer",
  label: "message peer",
  description:
    "Send task-relevant communication another local pi session (a peer from list_peers) needs, not routine broadcasts or gratuitous acknowledgments. The message is delivered into that session's conversation; any answer arrives later as a message, so do not poll.",
  promptSnippet: undefined,
  promptGuidelines: [PEER_GUIDANCE],
  parameters: messageParameters,
  enabled: peersToolEnabled,
  async execute(params, ctx, signal) {
    if (params.peer.trim() === "")
      return invalidParameter("peer", params.peer, "a session id or name from list_peers");
    if (params.message.trim() === "")
      return invalidParameter("message", params.message, "a non-empty message");
    const request: PeerMessageRequest = { peer: params.peer, message: params.message };
    return fromOutcome(await ctx.services.peers.message(request, signal), formatSent);
  },
};

function formatSent(r: PeerMessageReceipt): ToolResult {
  return {
    text: [
      `Message recorded for peer ${JSON.stringify(r.peer.name)} (session ${r.peer.sessionId}, record ${r.recordId}).`,
      "It is delivered into that session's conversation. Do not poll for a reply.",
    ].join("\n"),
    details: { peer: { ...r.peer }, recordId: r.recordId },
  };
}
