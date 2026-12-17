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
