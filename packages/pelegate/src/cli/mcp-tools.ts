// Adapts pelegate's own ToolDefs (whoami, list_peers, message_peer) to MCP tools, so Claude Code
// sees the same names, descriptions and parameter schemas the pi extension registers. The one thing
// pi does that this adapter must redo is validating arguments against the schema before `execute`.
// Everything the adapter could not reuse is listed in `docs/cli.md` (MCP reuse blockers).

import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import type {
  ChildToolContext,
  OwnerServices,
  ToolContext,
  ToolDef,
  ToolScope,
} from "../ports/tool.ts";
import type { OwnAuthority } from "../ports/approval.ts";
import type { Clock, IdGen, Logger, Notifier, SelfIdentity } from "../ports/runtime.ts";
import type { ChildRuntimeService, PeerService } from "../ports/services.ts";
import { CHILD_TOOLS } from "../child-tools/registry.ts";
import { COMMON_TOOLS } from "../tools/common-registry.ts";
import { TOOLS } from "../tools/registry.ts";
import { formatServiceError, unexpectedFailureText } from "../presentation/format.ts";
import type { Settings } from "../settings/schema.ts";
import { listPeers } from "../tools/list-peers.ts";
import { messagePeer } from "../tools/message-peer.ts";
import { whoami } from "../tools/whoami.ts";
import type { McpTool } from "./mcp.ts";

// TODO(#64): the reused descriptions say "pi session" and "messages from peers arrive
// automatically"; neither is true for a Claude Code caller until inbound delivery exists.
/** The tools the CLI serves: the peer surface only. */
export const MCP_TOOL_DEFS: readonly ToolDef[] = [whoami, listPeers, messagePeer];

/**
 * The tools of a delegated Claude Code child: the child tools plus the ones every agent gets. The
 * peer tools are not served (a child talks to its owner, not to peers).
 */
export const MCP_CHILD_TOOL_DEFS: readonly ToolDef<TSchema, ChildToolContext>[] = [
  ...CHILD_TOOLS,
  ...(COMMON_TOOLS as readonly ToolDef<TSchema, ChildToolContext>[]),
];

/**
 * The tools of a Claude Code owner: every owner tool the pi extension registers, plus the ones
 * every agent gets. The same gate (`enabled`, schema functions) decides which are served.
 */
export const MCP_OWNER_TOOL_DEFS: readonly ToolDef[] = [...TOOLS, ...COMMON_TOOLS];

/**
 * The owner side of a delegated child, which lets it delegate onward. Declared here because this is
 * the one module both composition roots may import: child-mcp.ts takes the factory,
 * owner-main.ts implements it.
 */
export interface ChildOwner {
  services: OwnerServices;
  /** Starts the owner services; call once the child runtime is ready. */
  start(signal: AbortSignal): Promise<void>;
  /** Waits (bounded) for the background start, stops the services, then the runtime, then the notice coalescer. */
  close(started: Promise<unknown>, stopRuntime: () => Promise<unknown>): Promise<void>;
  /** True while a notice is held for merging, a child of this agent works or its result is not delivered. */
  holdsResult(): boolean;
  /** False for an agent with no definitions to delegate to and no agents of its own. */
  offersTools: boolean;
  /** Labels of this agent's children still working, as an interrupted result names them. */
  runningAgents(): readonly string[];
  revokeBelow(tool: string): Promise<readonly string[]>;
}

export interface ChildOwnerInput {
  identity: SelfIdentity;
  /** The owner's settings snapshot (A8). */
  settings: Settings;
  /** The owner's bootstrap record; undefined when it cannot be read. It alone decides the depth. */
  bootstrap: { depth: number; allowedDefinitions: readonly string[] } | undefined;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  pelegateVersion: string;
  /** Opens the notice sink; called only when this agent may delegate. */
  notifier(): Notifier;
  ownAuthority: OwnAuthority;
}

/** `owner` is absent when this agent may not delegate; `problem` then says why, if it is a fault. */
export type OpenChildOwner = (input: ChildOwnerInput) => { owner?: ChildOwner; problem?: string };

export interface McpToolDeps {
  settings: Settings;
  /** The settings in force when a call runs (the owner's snapshot, in a child); default `settings`. */
  currentSettings?: () => Settings;
  identity: SelfIdentity;
  /** The peer service; absent in child mode, where no peer tool is served. */
  peers?: PeerService;
  /** Present exactly in child mode: serves MCP_CHILD_TOOL_DEFS with this runtime. */
  child?: ChildRuntimeService;
  /** Owner mode: serves MCP_OWNER_TOOL_DEFS over these services (their `peers` is the peer service). With `child`, adds its owner tools minus the peer tools. */
  owner?: OwnerServices;
  clock: Clock;
  insideHc: boolean;
  log(message: string): void;
}

// The owner-service bundle has five members; the CLI builds only the peer one. A tool outside the
// peer surface that reaches for another service fails loudly instead of misbehaving.
function unavailable(name: string): never {
  throw new Error(
    `The ${name} service is not available in the pelegate CLI. Action: use a peer tool, or run this tool from a pi session.`,
  );
}
const absent = (name: string) =>
  new Proxy({}, { get: () => () => unavailable(name) }) as OwnerServices[keyof OwnerServices];

export function mcpTools(deps: McpToolDeps): McpTool[] {
  const scope: ToolScope = {
    depth: deps.child ? deps.identity.depth : 0,
    isChild: deps.child !== undefined,
    insideHc: deps.insideHc,
  };
  const gate = { settings: deps.settings, scope };
  const services =
    deps.owner ??
    ({
      delegation: absent("delegation"),
      messaging: absent("messaging"),
      inspection: absent("inspection"),
      peers: deps.peers ?? absent("peers"),
      status: absent("status"),
    } as OwnerServices);
  let calls = 0;
  const childDefs = [
    ...(MCP_CHILD_TOOL_DEFS as readonly ToolDef[]),
    ...(deps.owner
      ? TOOLS.filter((t) => t.name !== listPeers.name && t.name !== messagePeer.name)
      : []),
  ];
  const defs: readonly ToolDef[] = deps.child
    ? childDefs
    : deps.owner
      ? MCP_OWNER_TOOL_DEFS
      : MCP_TOOL_DEFS;
  return defs
    .filter((def) => def.enabled?.(gate) ?? true)
    .map((def) => {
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
          const ctx: ToolContext | ChildToolContext = {
            settings: deps.currentSettings?.() ?? deps.settings,
            services,
            scope,
            identity: deps.identity,
            clock: deps.clock,
            toolCallId: `mcp-${++calls}`,
            ...(deps.child ? { child: deps.child } : {}),
          };
          try {
            const result = await def.execute(args, ctx, undefined);
            return { text: result.text, isError: result.isError === true };
          } catch (error) {
            deps.log(`${def.name} threw: ${String(error)}`);
            return {
              isError: true,
              text: unexpectedFailureText(
                def.name,
                error,
                "retry; if it persists, run the server with PELEGATE_CLI_DEBUG=1 and read stderr.",
              ),
            };
          }
        },
      };
    });
}
