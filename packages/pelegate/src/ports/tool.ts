// Tool and command definitions (design section 2.4). tools/, child-tools/ and commands/ export
// values of these types; adapters/pi-tools.ts and pi-commands.ts register them with pi.

import type { Static, TSchema } from "typebox";
import type { Resolved } from "../settings/resolve.ts";
import type { Settings } from "../settings/schema.ts";
import type { HcEndpoint } from "./hc.ts";
import type { Clock, SelfIdentity } from "./runtime.ts";
import type {
  AgentView,
  ChildRuntimeService,
  DelegationService,
  InspectionService,
  MessagingService,
  PeerService,
} from "./services.ts";

/** Facts that decide which tools are shown and how their schemas look. */
export interface ToolScope {
  /** 0 for a top-level owner. */
  depth: number;
  isChild: boolean;
  /** This session runs in an hc terminal whose id the endpoint resolver trusted. */
  insideHc: boolean;
}

/** Input to `enabled` gates and schema functions; re-evaluated on every registry refresh. */
export interface GateInput {
  settings: Settings;
  scope: ToolScope;
}

export interface OwnerServices {
  delegation: DelegationService;
  messaging: MessagingService;
  inspection: InspectionService;
  peers: PeerService;
}

/** What an owner tool receives. Built per call by the composition root. */
export interface ToolContext {
  settings: Settings;
  services: OwnerServices;
  scope: ToolScope;
  identity: SelfIdentity;
  clock: Clock;
  /** pi's id for this call; use it as an idempotency or truncation key. */
  toolCallId: string;
}

/** What a child tool receives: the owner context plus the child runtime. */
export interface ChildToolContext extends ToolContext {
  child: ChildRuntimeService;
}

/** A tool's answer. The adapter maps it to pi's AgentToolResult. */
export interface ToolResult {
  /** Model-visible text. */
  text: string;
  /** Structured data for renderers; not sent to the model. Must be JSON-serializable. */
  details?: Readonly<Record<string, unknown>>;
  /** Report a failure without throwing: the model sees `text` as an error result. */
  isError?: boolean;
}

/**
 * A model-callable tool.
 *
 * `parameters` may be a function of settings and scope (e.g. delegate_agent exposes `cwd` only
 * when `delegation.allowAgentCwdOverride` is on); the adapter re-registers the tool when the
 * evaluated schema changes. `enabled` hides the tool through `pi.setActiveTools` (pi cannot
 * unregister); a hidden tool's `execute` is never called by the model.
 */
export interface ToolDef<P extends TSchema = TSchema, C extends ToolContext = ToolContext> {
  name: string;
  label: string;
  description: string;
  /** One line for pi's "Available tools" prompt section. */
  promptSnippet?: string;
  /** Bullets appended to pi's Guidelines section while the tool is active. */
  promptGuidelines?: readonly string[];
  parameters: P | ((gate: GateInput) => P);
  /** Defaults to always enabled. */
  enabled?: (gate: GateInput) => boolean;
  /** pi exposure; defaults to `direct`. `await_owner` uses `model-only`, as in herdsman. */
  exposure?: "direct" | "model-only";
  /** Herdsman runs every coordination tool sequentially; defaults to `sequential`. */
  executionMode?: "sequential" | "parallel";
  execute(params: Static<P>, ctx: C, signal: AbortSignal | undefined): Promise<ToolResult>;
}

/** What a command receives. commands/ reads AgentView, never services (design section 2.1). */
export interface CommandContext {
  settings: Settings;
  /** The resolution behind `settings`: per-key sources and issues, for `/pelegate-settings`. */
  resolved: Resolved;
  scope: ToolScope;
  identity: SelfIdentity;
  view: AgentView;
  /** The resolved hc endpoint, or undefined when resolution failed. */
  endpoint?: HcEndpoint;
}

export interface CommandCompletion {
  value: string;
  label: string;
  description?: string;
}

export interface CommandResult {
  /** Shown to the user, not the model. */
  text: string;
  level: "info" | "warning" | "error";
}

/** A slash command. pi cannot hide commands, so there is no gate; `run` reports unavailability. */
export interface CommandDef<C extends CommandContext = CommandContext> {
  name: string;
  description: string;
  complete?: (prefix: string) => readonly CommandCompletion[] | null;
  run(args: string, ctx: C, signal: AbortSignal | undefined): Promise<CommandResult>;
}

/**
 * Builds the context for one call. Called at execute time, not registration time, because
 * services start in `session_start`. Throws an Error with cause and action ("pelegate is not
 * started in this session; run /reload") when the runtime is not ready.
 */
export type MakeContext<C, Info> = (info: Info) => C;
