// The client of FreeHand's own web API, for `pelegate freehand` (docs/cli.md, "FreeHand as an owner").
// The launcher starts `freehand web --json --no-open` itself, so the address and the token are its
// own: they are held in memory only and never printed, logged or put in an error text (a terminal
// screen is readable through hc, and a URL carries the token).
//
// Decisions:
// - Loopback only. `parseServerLine` and the client constructor both refuse any other host, so a
//   token the launcher created is never sent anywhere else.
// - The token travels as `Authorization: Bearer` and never in a URL; requests carry no `Origin`
//   header (a non-browser client), which FreeHand accepts, so none of its Host, Origin or content
//   type checks is weakened for us.
// - Every failure is a `FreehandWebError` with the cause and the action, and says whether a retry
//   can help: 409 (the session is busy in another window), 429, 5xx and a network failure can,
//   a rejected token, a missing session or a bad request cannot.
// - Nothing here types into a terminal; the only target is the loopback server.

export type MessageMode = "steer" | "queue";

/** What a successful `/message` reports: `started` (an idle session began a turn) or `queued`. */
export type SendResult = string;

/** One event of a session's server-sent stream; the type decides which other fields exist. */
export interface FreehandWebEvent {
  type: string;
  [field: string]: unknown;
}

export interface ServerAddress {
  /** `http://127.0.0.1:<port>`: scheme, loopback host and port, no token. */
  origin: string;
  /** Held in memory only. */
  token: string;
}

export type AddressResult = { ok: true; value: ServerAddress } | { ok: false; message: string };

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]"]);

/** True for the hosts the launcher may talk to: 127.0.0.1 and ::1. */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

/**
 * Reads the single JSON line `freehand web --json` prints (`{"url": "http://127.0.0.1:PORT/?token=T", ...}`).
 * The failure texts never quote the line, because it holds the token.
 */
export function parseServerLine(line: string): AddressResult {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return {
      ok: false,
      message:
        "the first line FreeHand printed is not JSON, so its address cannot be read. Action: check that `launch.freehandCommand` runs a FreeHand that supports `web --json --no-open` (run `freehand web --help`).",
    };
  }
  const url =
    typeof value === "object" && value !== null ? (value as { url?: unknown }).url : undefined;
  if (typeof url !== "string")
    return {
      ok: false,
      message:
        "the first line FreeHand printed has no `url` field, so its address cannot be read. Action: update FreeHand, or report the version you run.",
    };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      ok: false,
      message:
        "FreeHand printed an address that is not a URL. Action: update FreeHand, or report the version you run.",
    };
  }
  if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname))
    return {
      ok: false,
      message: `FreeHand's server is at ${parsed.protocol}//${parsed.hostname}, which is not a loopback address (127.0.0.1 or ::1), so pelegate refuses to send it anything. Action: run a FreeHand whose web server listens on 127.0.0.1 only.`,
    };
  const token = parsed.searchParams.get("token");
  if (token === null || token === "")
    return {
      ok: false,
      message:
        "FreeHand's address has no token, so its API cannot be called. Action: update FreeHand, or report the version you run.",
    };
  return { ok: true, value: { origin: parsed.origin, token } };
}

export interface FreehandWebErrorInit {
  /** The HTTP status; 0 when no answer came. */
  status: number;
  /** FreeHand's own error code (`needs_trust`, `refused`, ...), when it sent one. */
  code?: string;
  retryable: boolean;
}

/** A failed request; `message` holds the cause and the action and never the token or the URL. */
export class FreehandWebError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  /** True when trying again can succeed: busy session, server error, network failure. */
  readonly retryable: boolean;

  constructor(message: string, init: FreehandWebErrorInit, options?: ErrorOptions) {
    super(message, options);
    this.name = "FreehandWebError";
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
  }
}

export interface FreehandWebClientOptions extends ServerAddress {
  /** For tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** One request's time limit (`launch.freehandOwnerRequestTimeoutMs`); the event stream has none. */
  requestTimeoutMs: number;
}

const HTTP_CONFLICT = 409; // pelegate-protocol: HTTP status
const HTTP_TOO_MANY = 429; // pelegate-protocol: HTTP status
const HTTP_SERVER_ERROR = 500; // pelegate-protocol: HTTP status
const HTTP_FORBIDDEN = 403; // pelegate-protocol: HTTP status
export const HTTP_NOT_FOUND = 404; // pelegate-protocol: HTTP status
const HTTP_OK = 200; // pelegate-protocol: HTTP status

function actionFor(status: number, code: string | undefined, what: string): string {
  if (status === HTTP_FORBIDDEN)
    return "FreeHand's server rejected pelegate's token (or its Host or Origin check). Action: restart `pelegate freehand`; if it repeats, update FreeHand and report the version.";
  if (status === HTTP_NOT_FOUND)
    return "the session does not exist on the server. Action: restart `pelegate freehand`, which creates a new one.";
  if (status === HTTP_CONFLICT && code === "needs_trust")
    return "FreeHand does not trust this folder yet. Action: run `pelegate freehand --trust` to trust it, or answer yes at the prompt.";
  if (status === HTTP_CONFLICT)
    return `the session is busy in another FreeHand window. Action: close the other window working on this session; ${what} is retried meanwhile.`;
  if (status === HTTP_TOO_MANY || status >= HTTP_SERVER_ERROR)
    return `${what} is retried with a growing delay. Action: if it keeps failing, check FreeHand's own output and restart \`pelegate freehand\`.`;
  return "Action: update FreeHand to a release whose web API matches this pelegate, or report the version you run.";
}

export class FreehandWebClient {
  readonly #origin: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: FreehandWebClientOptions) {
    const parsed = new URL(options.origin);
    if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname))
      throw new Error(
        `FreeHand's server address ${parsed.protocol}//${parsed.hostname} is not a loopback address, so pelegate will not send it its token. Action: run a FreeHand whose web server listens on 127.0.0.1 only.`,
      );
    this.#origin = parsed.origin;
    this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.requestTimeoutMs;
  }

  /** `POST /api/sessions {cwd}` and the new session's id. */
  async createSession(cwd: string): Promise<string> {
    const body = await this.#json("POST", "/api/sessions", { cwd }, "creating the session");
    const id = body.id;
    if (typeof id !== "string" || id === "")
      throw new FreehandWebError(
        "FreeHand's reply to creating a session has no id. Action: update FreeHand, or report the version you run.",
        { status: HTTP_OK, retryable: false },
      );
    return id;
  }

  /** `POST /api/trust {cwd, trusted}`. */
  async setTrust(cwd: string, trusted: boolean): Promise<void> {
    await this.#json("POST", "/api/trust", { cwd, trusted }, "recording the trust answer");
  }

  /** `POST /api/sessions/<id>/message`; `steer` on an idle session starts a turn, on a busy one queues it. */
  async postMessage(
    sessionId: string,
    text: string,
    mode: MessageMode = "steer",
  ): Promise<SendResult> {
    const body = await this.#json(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/message`,
      { text, mode },
      "delivering the message",
    );
    return typeof body.result === "string" ? body.result : "started";
  }

  /** `POST /api/sessions/<id>/interrupt`. */
  async interrupt(sessionId: string): Promise<void> {
    await this.#json(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      {},
      "interrupting the turn",
    );
  }

  /**
   * Opens the session's event stream. Resolves once the server has answered 200 (so a missing
   * session or a rejected token fails here); iterating yields events until the server closes the
   * stream or `signal` aborts. `after` resumes from a sequence number.
   */
  async events(
    sessionId: string,
    options: { signal?: AbortSignal; after?: number } = {},
  ): Promise<AsyncGenerator<FreehandWebEvent>> {
    const query = options.after === undefined ? "" : `?after=${options.after}`;
    const response = await this.#request(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/events${query}`,
      undefined,
      options.signal,
      "reading the session's events",
    );
    if (response.body === null)
      throw new FreehandWebError(
        "FreeHand's event stream has no body. Action: restart `pelegate freehand`; if it repeats, update FreeHand.",
        { status: HTTP_OK, retryable: true },
      );
    return readEvents(response.body);
  }

  async #request(
    method: string,
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    what: string,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    // The event stream is long-lived, so only its caller's signal ends it; other requests are bounded.
    const limit = method === "GET" ? signal : signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.#fetch(`${this.#origin}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(limit ? { signal: limit } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = timeout.aborted ? `no answer within ${this.#timeoutMs} ms` : errorCause(error);
      throw new FreehandWebError(
        `${what} failed: FreeHand's server could not be reached (${reason}). Action: check that the FreeHand server is still running${what.startsWith("delivering") ? "; the message is retried meanwhile" : ""}. If \`pelegate freehand\` reports that the server ended, start it again.`,
        { status: 0, retryable: true },
        { cause: error },
      );
    }
    if (response.ok) return response;
    const detail = await readError(response);
    const retryable =
      response.status === HTTP_CONFLICT
        ? detail.code !== "needs_trust"
        : response.status === HTTP_TOO_MANY || response.status >= HTTP_SERVER_ERROR;
    throw new FreehandWebError(
      `${what} failed with HTTP ${response.status}${detail.message === "" ? "" : ` (${detail.message})`}; ${actionFor(response.status, detail.code, what)}`,
      { status: response.status, ...(detail.code ? { code: detail.code } : {}), retryable },
    );
  }

  async #json(
    method: string,
    path: string,
    body: unknown,
    what: string,
  ): Promise<Record<string, unknown>> {
    const response = await this.#request(method, path, body, undefined, what);
    try {
      const value: unknown = await response.json();
      return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
}

const MAX_DETAIL = 200; // pelegate-protocol: bounds the server's own error text echoed in a message

async function readError(response: Response): Promise<{ message: string; code?: string }> {
  try {
    const value = (await response.json()) as { error?: unknown; code?: unknown };
    const message = typeof value.error === "string" ? value.error.slice(0, MAX_DETAIL) : "";
    return { message, ...(typeof value.code === "string" ? { code: value.code } : {}) };
  } catch {
    return { message: "" };
  }
}

function errorCause(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | undefined)?.cause;
  if (typeof cause?.code === "string") return cause.code;
  if (typeof cause?.message === "string") return cause.message;
  return error instanceof Error ? error.message : String(error);
}

const LINE_END = /\r\n|\n|\r/;
const CRLF_LENGTH = 2; // pelegate-protocol: the length of "\r\n"

/** Parses a server-sent-event stream into the JSON events of its `data:` fields; comments and bad JSON are skipped. */
export async function* readEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<FreehandWebEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const reader = body.getReader();
  const flush = (): FreehandWebEvent | undefined => {
    const text = data.join("\n");
    data = [];
    if (text === "") return undefined;
    try {
      const value = JSON.parse(text) as unknown;
      if (
        typeof value === "object" &&
        value !== null &&
        typeof (value as FreehandWebEvent).type === "string"
      )
        return value as FreehandWebEvent;
    } catch {
      // a frame that is not JSON is not ours to interpret
    }
    return undefined;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (;;) {
        const at = buffer.search(LINE_END);
        if (at < 0) break;
        // A "\r" that ends the buffer may be half of "\r\n": wait for the next chunk.
        if (buffer[at] === "\r" && at === buffer.length - 1 && !done) break;
        const length = buffer.startsWith("\r\n", at) ? CRLF_LENGTH : 1;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + length);
        if (line === "") {
          const event = flush();
          if (event) yield event;
        } else if (line.startsWith("data:")) {
          data.push(line.slice("data:".length).replace(/^ /, ""));
        }
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}
