// The wire protocol of the owner-tool socket (issue #98), shared by the server (tool-server.ts), the
// socket transport (tool-transport.ts) and the `pelegate tool` client (cli/tool-client.ts). Pure:
// names, bounds, and the request and response shapes with their codecs. No I/O.
//
// One connection carries one newline-terminated JSON request and one newline-terminated JSON
// response, then closes. Every bound here is a protocol constant, not a setting: both ends must
// agree on it, so a user-tunable value would only let them disagree.

/** The environment names the owner's host gives its shell (the port's `ToolServer.env` keys). */
export const TOOL_SOCKET_ENV = "PELEGATE_TOOL_SOCKET";
export const TOOL_TOKEN_ENV = "PELEGATE_TOOL_TOKEN";

/** A request larger than this is refused before it is parsed. */
export const MAX_REQUEST_BYTES = 1_048_576; // pelegate-protocol: bounds the memory one unauthenticated connection can claim
/** A tool result larger than this is refused by the server and by the client. */
export const MAX_RESPONSE_BYTES = 16_777_216; // pelegate-protocol: bounds a tool's text on the wire; larger output belongs in evidence files
/** How long the server waits for a complete request line before it closes the connection. */
export const REQUEST_READ_TIMEOUT_MS = 10_000; // pelegate-protocol: a caller writes its request at once; a silent one is dropped
/** Random bytes in the per-start token (hex encoded on the wire). */
export const TOKEN_BYTES = 32; // pelegate-protocol: 256 bits, not guessable
/** Longest usable Unix socket path in bytes: macOS `sun_path` is 104 including the terminating NUL. */
export const SOCKET_PATH_MAX_BYTES = 103; // pelegate-protocol: the smallest `sun_path` of the supported platforms, less the NUL
/** Hex characters of the session hash that names the socket. */
export const SOCKET_NAME_HEX = 16; // pelegate-protocol: 64 bits keep the name short; the token, not the name, authenticates

/** `tool` absent and `list` true asks for the served tool names. */
export interface ToolRequest {
  token: string;
  tool?: string;
  args?: Record<string, unknown>;
  list?: true;
}

export type ToolErrorCode =
  /** The token is missing or wrong. */
  | "auth"
  /** The named tool is not served; the message lists the ones that are. */
  | "unknown_tool"
  /** The request is not valid JSON of the right shape. */
  | "bad_request"
  /** The request or the result exceeds a bound. */
  | "too_large"
  /** No complete request arrived in time. */
  | "timeout";

/** `ok: true` means the owner ran the tool; a tool's own failure is `isError`, not `ok: false`. */
export type ToolResponse =
  | { ok: true; text: string; isError: boolean }
  | { ok: false; code: ToolErrorCode; message: string };

const ERROR_CODES: readonly string[] = [
  "auth",
  "unknown_tool",
  "bad_request",
  "too_large",
  "timeout",
] satisfies ToolErrorCode[];

/** Why a call never got a response from the owner. */
export type TransportFailure =
  | "not_found" // the socket path does not exist
  | "refused" // the path exists but nothing accepts connections
  | "denied" // the kernel refused the open (another user, or no access)
  | "closed" // the owner closed the connection before a complete response
  | "protocol" // the reply was not a valid response, or exceeded the bound
  | "other";

export class ToolTransportError extends Error {
  readonly failure: TransportFailure;
  constructor(failure: TransportFailure, message: string) {
    super(message);
    this.name = "ToolTransportError";
    this.failure = failure;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const encodeLine = (value: unknown): string => `${JSON.stringify(value)}\n`;

/**
 * The request in `line`, or the cause the server reports as `bad_request`. A refusal carries the
 * token the line offered ("" when none), so the server can check it before it says why.
 */
export function parseRequest(
  line: string,
): { ok: true; request: ToolRequest } | { ok: false; reason: string; token: string } {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, reason: "the request is not valid JSON", token: "" };
  }
  if (!isRecord(value)) return { ok: false, reason: "the request is not a JSON object", token: "" };
  const token = typeof value.token === "string" ? value.token : "";
  if (value.list === true) return { ok: true, request: { token, list: true } };
  if (typeof value.tool !== "string" || value.tool === "")
    return {
      ok: false,
      reason: "the request needs a `tool` name (or `list: true`)",
      token,
    };
  const args = value.args === undefined ? {} : value.args;
  if (!isRecord(args)) return { ok: false, reason: "`args` must be a JSON object", token };
  return { ok: true, request: { token, tool: value.tool, args } };
}

/** The response in `line`, or undefined when it is not one. */
export function parseResponse(line: string): ToolResponse | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.ok === true && typeof value.text === "string" && typeof value.isError === "boolean")
    return { ok: true, text: value.text, isError: value.isError };
  if (
    value.ok === false &&
    typeof value.message === "string" &&
    typeof value.code === "string" &&
    ERROR_CODES.includes(value.code)
  )
    return {
      ok: false,
      code: value.code as ToolErrorCode,
      message: value.message,
    };
  return undefined;
}
