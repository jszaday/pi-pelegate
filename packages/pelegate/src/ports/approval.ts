// The tool-approval port (#235): what a host's tool-call hook needs from the child runtime to hold a
// call for the owner's decision. Types only; ChildRuntime implements it, and the pi `tool_call`
// adapter calls it.

/** A call the host is about to run, as the hook saw it. */
export interface ToolCallToApprove {
  toolName: string;
  /** The call's input exactly as the model gave it. */
  input: Record<string, unknown>;
}

/**
 * The verdict for one call. `reason` is model-visible: it becomes the tool's error result, so it
 * states the cause and who decided (an owner agent's decision, never the user's approval).
 */
export type ApprovalVerdict = { allow: true } | { allow: false; reason: string };

export interface ToolApprovalGate {
  /**
   * Holds the call until the owner answers, the wait expires or `signal` aborts. Never rejects: any
   * failure is a denial with its cause, so a gated call is never run because something went wrong.
   */
  hold(call: ToolCallToApprove, signal?: AbortSignal): Promise<ApprovalVerdict>;
}

/** The agent whose held call an approver passes up to its own owner (#403), as the approver reports it. */
export interface OnBehalfOf {
  /** Label path below the asking agent: `leaf`, or `m2/leaf` when the call was passed up before. */
  agent: string;
  definition: string;
  cwd: string;
}

/** A descendant's held call that an agent may not approve alone. */
export interface PassedUpCall extends ToolCallToApprove {
  onBehalfOf: OnBehalfOf;
  /** When the descendant itself gives up: asking longer would ask about a call already denied. */
  expiresAt: number;
}

/** How a passed-up call ended. `cause` is a clause without a final stop. */
export type PassUpOutcome =
  | { outcome: "approved" }
  | { outcome: "denied" | "expired" | "withdrawn" | "refused"; cause: string };

/**
 * What an agent that has an owner of its own needs to answer its children's held calls: its approval
 * carries no more authority than it has itself (#403). A top-level owner has none.
 */
export interface OwnAuthority {
  /** The agent can run `tool` without asking anyone. Read when it answers. */
  mayRun(tool: string): boolean;
  /** Its own owner approved `tool` for the rest of its assignment. */
  granted(tool: string): boolean;
  /** Asks its own owner; approved at once for a granted tool. Never rejects. */
  passUp(call: PassedUpCall, signal?: AbortSignal): Promise<PassUpOutcome>;
}
