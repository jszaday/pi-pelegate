// Adapts pelegate's own ToolDefs (whoami, list_peers, message_peer) to MCP tools, so Claude Code
// sees the same names, descriptions and parameter schemas the pi extension registers. The one thing
// pi does that this adapter must redo is validating arguments against the schema before `execute`.
// Everything the adapter could not reuse is listed in `docs/cli.md` (MCP reuse blockers).

import { Value } from "typebox/value";
import type { OwnerServices, ToolContext, ToolDef, ToolScope } from "../ports/tool.ts";
import type { Clock, SelfIdentity } from "../ports/runtime.ts";
import type { PeerService } from "../ports/services.ts";
import { formatServiceError } from "../presentation/format.ts";
import type { Settings } from "../settings/schema.ts";
import { listPeers } from "../tools/list-peers.ts";
import { messagePeer } from "../tools/message-peer.ts";
import { whoami } from "../tools/whoami.ts";
import type { McpTool } from "./mcp.ts";

// TODO(mcp-tool-wording): the reused descriptions say "pi session" and "messages from peers arrive
// automatically"; neither is true for a Claude Code caller until inbound delivery exists.
/** The tools the CLI serves: the peer surface only. */
export const MCP_TOOL_DEFS: readonly ToolDef[] = [whoami, listPeers, messagePeer];

export interface McpToolDeps {
  settings: Settings;
  identity: SelfIdentity;
  peers: PeerService;
  clock: Clock;
  insideHc: boolean;
  log(message: string): void;
}

// The owner-service bundle has four members; the CLI builds only the peer one. A tool outside the
// peer surface that reaches for another service fails loudly instead of misbehaving.
function unavailable(name: string): never {
  throw new Error(
    `The ${name} service is not available in the pelegate CLI. Action: use a peer tool, or run this tool from a pi session.`,
  );
}
const absent = (name: string) =>
  new Proxy({}, { get: () => () => unavailable(name) }) as OwnerServices[keyof OwnerServices];

export function mcpTools(deps: McpToolDeps): McpTool[] {
  const scope: ToolScope = { depth: 0, isChild: false, insideHc: deps.insideHc };
  const gate = { settings: deps.settings, scope };
  const services = {
    delegation: absent("delegation"),
    messaging: absent("messaging"),
    inspection: absent("inspection"),
    peers: deps.peers,
  } as OwnerServices;
  let calls = 0;
  return MCP_TOOL_DEFS.filter((def) => def.enabled?.(gate) ?? true).map((def) => {
    const schema = typeof def.parameters === "function" ? def.parameters(gate) : def.parameters;
    return {
      name: def.name,
      title: def.label,
      description: def.description,
      // typebox schemas carry symbol keys (`Kind`); a JSON round trip leaves the plain schema.
      inputSchema: JSON.parse(JSON.stringify(schema)) as Record<string, unknown>,
      async call(args) {
        if (!Value.Check(schema, args)) {
          const first = [...Value.Errors(schema, args)][0];
          return {
            isError: true,
            text: formatServiceError({
              code: "invalid_request",
              message: `Arguments for ${def.name} are invalid${first ? `: ${first.instancePath || "(root)"} ${first.message}` : ""}.`,
              action: `Call ${def.name} again with arguments that match its input schema.`,
            }).text,
          };
        }
        const ctx: ToolContext = {
          settings: deps.settings,
          services,
          scope,
          identity: deps.identity,
          clock: deps.clock,
          toolCallId: `mcp-${++calls}`,
        };
        try {
          const result = await def.execute(args, ctx, undefined);
          return { text: result.text, isError: result.isError === true };
        } catch (error) {
          deps.log(`${def.name} threw: ${String(error)}`);
          return {
            isError: true,
            text: `${def.name} failed unexpectedly: ${error instanceof Error ? error.message : String(error)}\nAction: retry; if it persists, run the server with PELEGATE_CLI_DEBUG=1 and read stderr.`,
          };
        }
      },
    };
  });
}
