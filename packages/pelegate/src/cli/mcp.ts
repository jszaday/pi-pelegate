// A minimal MCP server over newline-delimited JSON-RPC 2.0 (the stdio transport), hand-rolled so
// the CLI needs no SDK. It knows nothing of pelegate: it serves whatever `McpTool`s it is given.
// stdout carries only protocol frames; the caller routes logs to stderr.
//
// Supported: initialize, notifications/initialized, ping, tools/list, tools/call. The handshake
// revisions up to 2025-11-25 are negotiated.
// TODO(#63): the 2026-07-28 revision drops the handshake for per-request version
// negotiation and `server/discover`; it is not implemented, so such a client gets -32601.

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  /** A plain JSON Schema object (`type: "object"`). */
  inputSchema: Record<string, unknown>;
  /** Runs the tool; a failure is a result with `isError: true`, never a throw. */
  call(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

export interface McpServerInfo {
  name: string;
  version: string;
}

/** Newest first; the first entry is offered when the client asks for a version we lack. */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const; // pelegate-protocol: MCP revisions that use the initialize handshake

// JSON-RPC 2.0 error codes.
const PARSE_ERROR = -32700; // pelegate-protocol: JSON-RPC 2.0
const INVALID_REQUEST = -32600; // pelegate-protocol: JSON-RPC 2.0
const METHOD_NOT_FOUND = -32601; // pelegate-protocol: JSON-RPC 2.0
const INVALID_PARAMS = -32602; // pelegate-protocol: JSON-RPC 2.0
const INTERNAL_ERROR = -32603; // pelegate-protocol: JSON-RPC 2.0

type Id = string | number | null;

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const failure = (id: Id, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

export interface McpServer {
  /** Handles one frame; resolves to the response frame, or undefined for a notification. */
  handle(line: string): Promise<string | undefined>;
}

export function createMcpServer(options: {
  tools: readonly McpTool[];
  info: McpServerInfo;
  log(message: string): void;
  /** Called after each `tools/list` has been answered (the child hooks wait for the first). */
  onToolsListed?(): void;
}): McpServer {
  const { tools, info, log, onToolsListed } = options;
  const byName = new Map(tools.map((t) => [t.name, t]));

  async function dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requested = isObject(params) ? params.protocolVersion : undefined;
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly unknown[]).includes(
          requested,
        )
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return { protocolVersion, capabilities: { tools: {} }, serverInfo: info };
      }
      case "ping":
        return {};
      case "tools/list": {
        const listed = {
          tools: tools.map((t) => ({
            name: t.name,
            ...(t.title !== undefined ? { title: t.title } : {}),
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        };
        try {
          onToolsListed?.();
        } catch (error) {
          log(`could not record that tools were listed: ${String(error)}`);
        }
        return listed;
      }
      case "tools/call": {
        if (!isObject(params) || typeof params.name !== "string")
          throw new RpcError(
            INVALID_PARAMS,
            "tools/call needs params.name (a string). Action: send {name, arguments}.",
          );
        const tool = byName.get(params.name);
        if (!tool)
          throw new RpcError(
            INVALID_PARAMS,
            `Unknown tool ${JSON.stringify(params.name)}. Action: call tools/list for the available tools.`,
          );
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!isObject(args))
          throw new RpcError(
            INVALID_PARAMS,
            "params.arguments must be an object. Action: send the tool's arguments as a JSON object.",
          );
        const result = await tool.call(args);
        return { content: [{ type: "text", text: result.text }], isError: result.isError };
      }
      default:
        throw new RpcError(
          METHOD_NOT_FOUND,
          `Method ${JSON.stringify(method)} is not supported. Action: use initialize, ping, tools/list or tools/call.`,
        );
    }
  }

  return {
    async handle(line) {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return failure(
          null,
          PARSE_ERROR,
          "Frame is not valid JSON. Action: send one JSON-RPC object per line.",
        );
      }
      if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
        return failure(
          null,
          INVALID_REQUEST,
          'Frame is not a JSON-RPC 2.0 request or notification (needs `jsonrpc: "2.0"` and a string `method`; batches are not supported). Action: send one request object per line.',
        );
      const hasId = "id" in message;
      const id = message.id;
      if (hasId && typeof id !== "string" && typeof id !== "number")
        return failure(
          null,
          INVALID_REQUEST,
          "Request `id` must be a string or number. Action: fix the id.",
        );
      if (!hasId) {
        // A notification gets no response, whatever its method. Unknown ones are only logged.
        if (message.method !== "notifications/initialized")
          log(`ignored notification ${message.method}`);
        return undefined;
      }
      try {
        const result = await dispatch(message.method, message.params);
        return JSON.stringify({ jsonrpc: "2.0", id, result });
      } catch (error) {
        if (error instanceof RpcError) return failure(id as Id, error.code, error.message);
        log(`internal error in ${message.method}: ${String(error)}`);
        return failure(
          id as Id,
          INTERNAL_ERROR,
          `Internal error in ${message.method}: ${error instanceof Error ? error.message : String(error)}. Action: retry; if it persists, run the server with PELEGATE_CLI_DEBUG=1 and read stderr.`,
        );
      }
    },
  };
}

/**
 * Feeds each non-empty line to the server and writes each response as one line. Requests run
 * concurrently (a slow tool does not block `ping`); resolves once input ends and every response
 * has been written.
 */
export async function serveLines(
  server: McpServer,
  lines: AsyncIterable<string>,
  write: (frame: string) => void,
  log: (message: string) => void = () => {},
): Promise<void> {
  const pending = new Set<Promise<void>>();
  const iterator = lines[Symbol.asyncIterator]();
  let stop!: () => void;
  const stopped = new Promise<"stopped">((resolve) => (stop = () => resolve("stopped")));
  let failed = false;
  while (!failed) {
    const next = await Promise.race([iterator.next(), stopped]);
    if (next === "stopped" || next.done) break;
    const line = next.value;
    if (line.trim() === "") continue;
    const task = server
      .handle(line)
      .then((frame) => {
        if (frame !== undefined) write(frame);
      })
      .catch((error: unknown) => {
        if (failed) return;
        failed = true;
        log(
          `pelegate mcp: could not write a response: ${error instanceof Error ? error.message : String(error)} Action: the client closed the connection; restart the MCP server from the client.`,
        );
        stop();
      });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  if (failed) void iterator.return?.();
  await Promise.all(pending);
}
