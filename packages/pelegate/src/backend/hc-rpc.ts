// Line-framed JSON-RPC 2.0 over a Unix socket (design section 4.2). One `HcConnection` is one
// socket: it correlates request ids, applies the call and connect timeouts through the Clock port,
// honors AbortSignal, maps hc's `error.data.kind` into `HcError`, and drops the connection when a
// line exceeds `hc.maxLineBytes`. It never reconnects; the client above decides what to do.

import { realpathSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HcError, HcErrorKind, HcMethodMap, HcMethodName } from "../ports/hc.ts";
import type { Clock, Env } from "../ports/runtime.ts";
import type { TraceSpan } from "../ports/trace.ts";
import type { Settings } from "../settings/schema.ts";

export type HcSettings = Settings["hc"];
export type HcRpcSettings = Pick<HcSettings, "callTimeoutMs" | "connectTimeoutMs" | "maxLineBytes">;

class HcErrorImpl extends Error implements HcError {
  override readonly name = "HcError" as const;
  readonly kind: HcErrorKind;
  readonly method?: HcMethodName;
  readonly hint?: string;

  constructor(
    kind: HcErrorKind,
    message: string,
    extra: { method?: HcMethodName; hint?: string; cause?: unknown } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.kind = kind;
    if (extra.method !== undefined) this.method = extra.method;
    if (extra.hint !== undefined) this.hint = extra.hint;
  }
}

/** Build an `HcError`. `message` must state the cause and the action. */
export function hcError(
  kind: HcErrorKind,
  message: string,
  extra: { method?: HcMethodName; hint?: string; cause?: unknown } = {},
): HcError {
  return new HcErrorImpl(kind, message, extra);
}

/** Structural check, the same one consumers outside backend/ use. */
export function isHcError(err: unknown): err is HcError {
  return err instanceof Error && err.name === "HcError";
}

/** Error kinds hc itself reports (the schema's `data.kind` values we know). */
const HC_KINDS: ReadonlySet<string> = new Set<HcErrorKind>([
  "not_found",
  "live",
  "finished",
  "invalid_params",
  "unavailable",
  "spawn_failed",
  "name_taken",
  "unsupported_generation",
  "needs_framed",
  "needs_update",
  "internal",
  "io",
]);

/** What to do next, per hc error kind, appended when hc gives no hint of its own. */
const KIND_ACTIONS: Readonly<Partial<Record<HcErrorKind, string>>> = {
  not_found: "check the terminal id; it may have been removed",
  live: "kill the terminal and wait for it to finish first",
  finished: "the terminal already ended; read its record instead",
  invalid_params: "fix the request parameters",
  unavailable: "retry shortly; if it persists run `hc server status`",
  spawn_failed: "check the command, cwd and environment of the launch",
  name_taken: "pick another name",
  unsupported_generation: "install a pelegate release that speaks this hc protocol generation",
  needs_framed: "this method needs a framed connection, which pelegate does not use; report a bug",
  needs_update: "update hc with `hc update`",
  internal: "retry; if it persists report it to the hc maintainers",
  io: "check disk space and permissions of hc's state directory",
};

/** Map a JSON-RPC `error` object to an `HcError`. */
export function rpcErrorToHcError(method: HcMethodName, error: unknown): HcError {
  const e = (typeof error === "object" && error !== null ? error : {}) as {
    message?: unknown;
    data?: { kind?: unknown; hint?: unknown };
  };
  const rawKind = typeof e.data?.kind === "string" ? e.data.kind : "internal";
  const kind: HcErrorKind = HC_KINDS.has(rawKind) ? (rawKind as HcErrorKind) : "internal";
  const message = typeof e.message === "string" ? e.message : rawKind;
  const hint = typeof e.data?.hint === "string" && e.data.hint !== "" ? e.data.hint : undefined;
  const raw = kind === rawKind ? "" : ` [hc kind ${rawKind}]`;
  const action = hint ?? KIND_ACTIONS[kind] ?? "retry";
  return hcError(kind, `hc ${method} failed (${kind}${raw}): ${message}; ${action}`, {
    method,
    ...(hint === undefined ? {} : { hint }),
  });
}

function isUnder(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realish(path: string): string {
  const abs = resolve(path);
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}

function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Amendment A2: with `PELEGATE_TEST=1` in `env`, a socket outside `os.tmpdir()` is refused, so a
 * test can never reach the user's real herdr-core session. The temp root is allowed in its given
 * form, with its parent resolved, and as its own real path, so a symlinked TMPDIR (macOS `/tmp` to
 * `/private/tmp`) still matches sockets that resolve to the real path (#248). Returns the error, or
 * undefined when the path is allowed. `tempRoot` is injectable for tests only.
 */
export function checkTestSocketGuard(
  env: Env,
  socketPath: string,
  tempRoot: string = tmpdir(),
): HcError | undefined {
  if (env.PELEGATE_TEST !== "1") return undefined;
  const target = realish(socketPath);
  const real = realOrUndefined(tempRoot);
  const roots = new Set([resolve(tempRoot), realish(tempRoot), real]);
  for (const root of roots) if (root !== undefined && isUnder(root, target)) return undefined;
  const named =
    real !== undefined && real !== resolve(tempRoot) ? `${tempRoot} (${real})` : tempRoot;
  return hcError(
    "guard",
    `refusing to connect to ${socketPath}: PELEGATE_TEST=1 allows only sockets under ${named} so tests never reach the real herdr-core session; point hc.socketPath or HC_SOCKET at a socket in the temp directory`,
  );
}

export interface HcRpcDeps {
  clock: Clock;
  settings: HcRpcSettings;
  /** Only `PELEGATE_TEST` is read, for the test-socket guard. */
  env: Env;
}

export interface HcCallOptions {
  signal?: AbortSignal;
  /** Overrides `hc.callTimeoutMs` for this call. */
  timeoutMs?: number;
  /** Runs on a result before the call resolves with it; the `HcError` it throws rejects the call. */
  check?: (result: unknown) => void;
  trace?: HcCallTrace;
}

/**
 * Where a call reports what its connection sees: the request was written, the answer came. The span is
 * told of answers while their lines are read, so that its times keep the order of the lines also when
 * several arrive in one chunk; a promise would settle only after the last of them. A result ends the span
 * with `ok`; for every failure the caller, who started the span, ends it.
 */
export interface HcCallTrace {
  span: TraceSpan;
  /** The caller's number for the connection. */
  connection: number;
}

/** Reports to `span`, if there is one; a sink that throws never breaks the call. */
export function report(span: TraceSpan | undefined, tell: (span: TraceSpan) => void): void {
  if (!span) return;
  try {
    tell(span);
  } catch {
    // Tracing is best-effort; the call's own result matters more.
  }
}

export interface HcConnection {
  call<K extends HcMethodName>(
    method: K,
    params: HcMethodMap[K]["params"],
    options?: HcCallOptions,
  ): Promise<HcMethodMap[K]["result"]>;
  /** Called for every line without an `id` (`event`, `heartbeat`, `missed`). */
  onNotification(listener: (method: string, params: unknown) => void): void;
  /** Called once when the connection ends, with why. Immediately if it already ended. */
  onClose(listener: (reason: HcError) => void): void;
  readonly closed: boolean;
  /** Close the socket and reject pending calls with kind `closed`. Resolves when the socket is gone. */
  close(): Promise<void>;
}

function connectFailure(socketPath: string, err: NodeJS.ErrnoException): HcError {
  const code = err.code ?? "unknown";
  const action =
    code === "EACCES"
      ? "check the permissions of the socket and its directory"
      : "run `hc server start`, or set hc.socketPath to the right socket";
  return hcError("connect", `cannot connect to hc at ${socketPath} (${code}): ${action}`, {
    cause: err,
  });
}

function openSocket(
  socketPath: string,
  deps: HcRpcDeps,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolveSocket, reject) => {
    if (signal?.aborted) {
      reject(hcError("aborted", `connecting to hc at ${socketPath} was aborted by the caller`));
      return;
    }
    const socket = net.createConnection({ path: socketPath });
    const done = () => {
      timer.cancel();
      signal?.removeEventListener("abort", onAbort);
      socket.off("error", onError);
      socket.off("connect", onConnect);
    };
    const fail = (err: HcError) => {
      done();
      socket.destroy();
      reject(err);
    };
    const onAbort = () =>
      fail(hcError("aborted", `connecting to hc at ${socketPath} was aborted by the caller`));
    const onError = (err: NodeJS.ErrnoException) => fail(connectFailure(socketPath, err));
    const onConnect = () => {
      done();
      resolveSocket(socket);
    };
    const timer = deps.clock.setTimeout(
      () =>
        fail(
          hcError(
            "connect",
            `connecting to hc at ${socketPath} took longer than hc.connectTimeoutMs (${deps.settings.connectTimeoutMs} ms); check that the core is responsive with \`hc server status\` or raise hc.connectTimeoutMs`,
          ),
        ),
      deps.settings.connectTimeoutMs,
    );
    socket.once("error", onError);
    socket.once("connect", onConnect);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface Pending {
  method: HcMethodName;
  span: TraceSpan | undefined;
  check: ((result: unknown) => void) | undefined;
  resolve(value: unknown): void;
  reject(err: HcError): void;
  cleanup(): void;
}

class Connection implements HcConnection {
  readonly #socket: net.Socket;
  readonly #deps: HcRpcDeps;
  readonly #socketPath: string;
  readonly #pending = new Map<number, Pending>();
  /** Traced calls that timed out or were aborted, until hc answers them or the connection ends. */
  readonly #givenUp = new Map<number, TraceSpan>();
  readonly #notify: Array<(method: string, params: unknown) => void> = [];
  readonly #closeListeners: Array<(reason: HcError) => void> = [];
  readonly #gone: Promise<void>;
  #nextId = 1;
  #buffer = "";
  #partialBytes = 0;
  #reason: HcError | undefined;

  constructor(socket: net.Socket, socketPath: string, deps: HcRpcDeps) {
    this.#socket = socket;
    this.#socketPath = socketPath;
    this.#deps = deps;
    socket.setEncoding("utf8");
    this.#gone = new Promise((res) => socket.once("close", () => res()));
    socket.on("data", (chunk: string) => this.#onData(chunk));
    socket.on("error", (err: NodeJS.ErrnoException) =>
      this.#end(
        hcError(
          "closed",
          `the hc connection at ${socketPath} failed (${err.code ?? err.message}); the client reconnects on the next call, run \`hc server status\` if it keeps failing`,
          { cause: err },
        ),
      ),
    );
    socket.on("end", () =>
      this.#end(
        hcError(
          "closed",
          `hc ended the connection at ${socketPath}; the client reconnects on the next call, run \`hc server status\` if hc stopped`,
        ),
      ),
    );
    socket.on("close", () =>
      this.#end(
        hcError(
          "closed",
          `hc closed the connection at ${socketPath}; the client reconnects on the next call, run \`hc server status\` if hc stopped`,
        ),
      ),
    );
  }

  get closed(): boolean {
    return this.#reason !== undefined;
  }

  onNotification(listener: (method: string, params: unknown) => void): void {
    this.#notify.push(listener);
  }

  onClose(listener: (reason: HcError) => void): void {
    if (this.#reason) listener(this.#reason);
    else this.#closeListeners.push(listener);
  }

  call<K extends HcMethodName>(
    method: K,
    params: HcMethodMap[K]["params"],
    options: HcCallOptions = {},
  ): Promise<HcMethodMap[K]["result"]> {
    const { signal, trace } = options;
    const timeoutMs = options.timeoutMs ?? this.#deps.settings.callTimeoutMs;
    return new Promise((resolveCall, reject) => {
      if (signal?.aborted) {
        reject(hcError("aborted", `hc ${method} was aborted by the caller`, { method }));
        return;
      }
      if (this.#reason) {
        reject(this.#reason);
        return;
      }
      const id = this.#nextId++;
      const settle = () => {
        timer.cancel();
        signal?.removeEventListener("abort", onAbort);
        this.#pending.delete(id);
      };
      const giveUp = () => {
        settle();
        if (trace) this.#givenUp.set(id, trace.span);
      };
      const onAbort = () => {
        giveUp();
        reject(hcError("aborted", `hc ${method} was aborted by the caller`, { method }));
      };
      const timer = this.#deps.clock.setTimeout(() => {
        giveUp();
        reject(
          hcError(
            "timeout",
            `hc ${method} got no reply within ${timeoutMs} ms (hc.callTimeoutMs); check the core with \`hc server status\` or raise hc.callTimeoutMs`,
            { method },
          ),
        );
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        method,
        span: trace?.span,
        check: options.check,
        resolve: (v) => resolveCall(v as HcMethodMap[K]["result"]),
        reject,
        cleanup: settle,
      });
      this.#socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
        if (err)
          this.#end(
            hcError("closed", `writing hc ${method} failed: ${err.message}; reconnect`, {
              method,
              cause: err,
            }),
          );
      });
      if (trace) report(trace.span, (s) => s.sent(trace.connection));
    });
  }

  close(): Promise<void> {
    this.#end(hcError("closed", `the hc connection at ${this.#socketPath} was closed by pelegate`));
    return this.#gone;
  }

  #end(reason: HcError): void {
    if (this.#reason) return;
    this.#reason = reason;
    this.#socket.destroy();
    for (const p of this.#pending.values()) {
      p.cleanup();
      p.reject(hcError(reason.kind, reason.message, { method: p.method }));
    }
    this.#givenUp.clear();
    for (const l of this.#closeListeners.splice(0)) l(reason);
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    let nl = this.#buffer.indexOf("\n");
    if (nl === -1) {
      this.#partialBytes += Buffer.byteLength(chunk);
      if (this.#partialBytes > this.#deps.settings.maxLineBytes) this.#tooLong();
      return;
    }
    while (nl !== -1 && !this.#reason) {
      const line = this.#buffer.slice(0, nl);
      this.#buffer = this.#buffer.slice(nl + 1);
      if (Buffer.byteLength(line) > this.#deps.settings.maxLineBytes) {
        this.#tooLong();
        return;
      }
      if (line !== "") this.#onLine(line);
      nl = this.#buffer.indexOf("\n");
    }
    this.#partialBytes = Buffer.byteLength(this.#buffer);
    if (this.#partialBytes > this.#deps.settings.maxLineBytes) this.#tooLong();
  }

  #tooLong(): void {
    this.#end(
      hcError(
        "protocol",
        `hc sent a line longer than hc.maxLineBytes (${this.#deps.settings.maxLineBytes} bytes); the connection was dropped, raise hc.maxLineBytes or narrow the request`,
      ),
    );
  }

  #onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.#end(
        hcError(
          "protocol",
          "hc sent a line that is not JSON; the connection was dropped, report it with the hc version",
        ),
      );
      return;
    }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      this.#end(
        hcError(
          "protocol",
          "hc sent a JSON line that is not an object; the connection was dropped, report it with the hc version",
        ),
      );
      return;
    }
    const m = msg as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      result?: unknown;
      error?: unknown;
    };
    if (typeof m.id === "number") {
      const p = this.#pending.get(m.id);
      if (!p) {
        // A reply to a call that already timed out or was aborted: only its trace wants to know.
        report(this.#givenUp.get(m.id), (s) => s.answered());
        this.#givenUp.delete(m.id);
        return;
      }
      if (m.error === undefined && !Object.hasOwn(m, "result")) {
        report(p.span, (s) => s.answered());
        // Neither a result nor an error: not an empty success. The reply stream cannot be trusted.
        this.#end(
          hcError(
            "protocol",
            `hc answered ${p.method} with neither a result nor an error; the connection was dropped, report it with the hc version`,
            { method: p.method },
          ),
        );
        return;
      }
      p.cleanup();
      if (m.error !== undefined) {
        report(p.span, (s) => s.answered());
        p.reject(rpcErrorToHcError(p.method, m.error));
        return;
      }
      try {
        p.check?.(m.result);
      } catch (err) {
        report(p.span, (s) => s.answered());
        p.reject(err as HcError);
        return;
      }
      report(p.span, (s) => s.end("ok"));
      p.resolve(m.result);
      return;
    }
    if (typeof m.method === "string") {
      for (const l of this.#notify) l(m.method, m.params);
    }
  }
}

/**
 * Open a connection to hc's socket. Rejects with kind `guard` (test socket outside the temp dir),
 * `connect` (missing, refused or slow socket) or `aborted`.
 */
export async function connectHc(
  socketPath: string,
  deps: HcRpcDeps,
  signal?: AbortSignal,
): Promise<HcConnection> {
  const guard = checkTestSocketGuard(deps.env, socketPath);
  if (guard) throw guard;
  const socket = await openSocket(socketPath, deps, signal);
  return new Connection(socket, socketPath, deps);
}
