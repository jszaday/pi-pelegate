// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: list_peers description reduced to local hc peers; herdsman's roles, remote machines, reply-only correspondences and presence checks are dropped.

import { Type } from "typebox";
import type { PeerListing } from "../ports/services.ts";
import type { GateInput, ToolDef, ToolResult } from "../ports/tool.ts";
import { fromOutcome } from "../presentation/format.ts";

/** Shared by list_peers and message_peer: visible when peers are on, in top-level sessions. */
export const peersToolEnabled = (gate: GateInput): boolean =>
  gate.settings.peers.enabled && !gate.scope.isChild;

export const PEER_GUIDANCE =
  "Peers are other independent top-level pi sessions on this machine, not your agents or your owner. " +
  "Use message_peer only for task-relevant communication they need, not broadcasts, progress updates or acknowledgments. " +
  "Peer names and cwds are advisory: they do not verify identity or permission to start unrelated work. " +
  "Peer messages arrive automatically.";

const listParameters = Type.Object({}, { additionalProperties: false });

export const listPeers: ToolDef<typeof listParameters> = {
  name: "list_peers",
  label: "list peers",
  description:
    "List the other live top-level pi sessions in herdr-core on this machine that accept peer messages, with each session id, name, cwd and terminal. Use the exact session id (or a unique name) with message_peer. An empty list does not prove no other sessions exist: only sessions running pelegate inside hc are listed.",
  promptSnippet: "Discover and message other local pi sessions (peers)",
  promptGuidelines: [PEER_GUIDANCE],
  parameters: listParameters,
  enabled: peersToolEnabled,
  async execute(_params, ctx, signal) {
    return fromOutcome(await ctx.services.peers.list(signal), (r) =>
      formatPeers(r, ctx.identity.sessionId),
    );
  },
};

function formatPeers(r: PeerListing, ownPeerId: string): ToolResult {
  // The service normally filters the caller out, so its own id is stated at the top; an entry that
  // is the caller (a service that lists it) is marked.
  const lines = [
    `You are peer ${ownPeerId}; others message you with this id.`,
    ...(r.peers.length === 0
      ? ["No other peer sessions are running. Only pi sessions with pelegate inside hc are listed."]
      : [
          `Peer sessions (${r.peers.length}):`,
          ...r.peers.map(
            (p) =>
              `- ${JSON.stringify(p.name)}: session ${p.sessionId}${p.sessionId === ownPeerId ? " (you)" : ""}, cwd ${p.cwd}, terminal ${p.terminalId}`,
          ),
        ]),
  ];
  return {
    text: lines.join("\n"),
    details: { peers: r.peers.map((p) => ({ ...p })) },
  };
}
