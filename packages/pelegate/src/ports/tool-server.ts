// The owner-tool socket (issue #98): a long-lived owner runtime serves its tools to bash-only hosts
// over a 0600 Unix socket under the data root, and `pelegate tool <name> --json -` is the client.
// Types only; the server is implemented in adapters/ and the client in cli/.

/** One owner tool as the socket serves it: the call shape of an MCP tool (a failure is a result, never a throw). */
export interface ServedTool {
  name: string;
  call(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

export interface ToolServerOptions {
  /** Root of pelegate's state; the socket directory lives under it. */
  dataRoot: string;
  /** The owning session's id. Only a caller that proves it belongs to this session is served. */
  sessionId: string;
  tools: readonly ServedTool[];
}

export interface ToolServer {
  /** Absolute path of the Unix socket (mode 0600, in a 0700 directory). */
  socketPath: string;
  /**
   * The environment names the owner's host must give its shell so `pelegate tool` finds and
   * authenticates to this server (`PELEGATE_TOOL_SOCKET` and `PELEGATE_TOOL_TOKEN`).
   */
  env: Readonly<Record<string, string>>;
  /** Stops serving and removes the socket. Idempotent. */
  close(): Promise<void>;
}

export type StartToolServer = (options: ToolServerOptions) => Promise<ToolServer>;
