// The real herdr-core client behind the `HcBackend` port (design section 4).
//
// Connections: one request connection, opened lazily and re-opened after it drops, one connection
// for each call that hc can hold for long, and one event connection per subscription (S3: a
// subscribed connection serves no requests, and each subscription has its own filter, so they cannot
// share a connection). Each event connection is drained continuously; `missed`, a reconnect and a
// lapsed heartbeat each yield a fresh snapshot.
//
// Decision (#486): hc answers one connection in order, so a call that it can hold for long does not
// use the request connection: it gets one of its own, opened for it and closed after its answer.
// Those calls are a read with history (`lines` above 0), which hc gets from an idle full-screen
// program by scrolling it (29 s on hc 0.1.23), and `terminal.interrupt`, which hc holds back until
// such a read of its terminal ends. A connection per call leaves nothing to reconnect or time out
// while idle, lets two of them run at once, and fails alone. Every other call takes milliseconds.
//
// Decision: one event connection per subscription rather than a shared one, because
// `events.subscribe` takes the filter per connection. The port's "close when no subscription is
// left" holds trivially: closing a subscription closes its own connection.

import type {
  HcBackend,
  HcError,
  HcEndpoint,
  HcEvent,
  HcHelloResult,
  HcInterruptParams,
  HcInterruptResult,
  HcLabels,
  HcListParams,
  HcListResult,
  HcMethodMap,
  HcMethodName,
  HcReadParams,
  HcReadResult,
  HcRemoveResult,
  HcRunParams,
  HcServerStatus,
  HcStreamItem,
  HcSubscribeFilter,
  HcSubscription,
  HcTerminal,
  TerminalId,
} from "../ports/hc.ts";
import type { Clock, Env, Logger, TimerHandle } from "../ports/runtime.ts";
import type { TraceSink, TraceSpan } from "../ports/trace.ts";
import { HC_METHODS } from "./hc-methods.ts";
import {
  connectHc,
  hcError,
  isHcError,
  report,
  type HcCallOptions,
  type HcConnection,
  type HcSettings,
} from "./hc-rpc.ts";

const PROTOCOL_GENERATION = 1; // pelegate-protocol: the only hc protocol generation pelegate speaks
const MS_PER_SECOND = 1000; // pelegate-protocol: terminal.interrupt `timeout` is in seconds

export interface HcClientDeps {
  endpoint: HcEndpoint;
  /** Only `PELEGATE_TEST` is read (the test-socket guard). */
  env: Env;
  clock: Clock;
  settings: HcSettings;
  logger?: Logger;
  trace?: TraceSink;
}

interface Session {
  conn: HcConnection;
  /** Which of this client's connections for calls it is, counted from 1; the trace names it. */
  number: number;
  hello: HcHelloResult;
}

function asHcError(err: unknown, fallbackKind: "closed" | "protocol" = "closed"): HcError {
  if (isHcError(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  return hcError(fallbackKind, `unexpected hc client failure: ${message}; report a bug`, {
    cause: err,
  });
}

function abortedError(what: string): HcError {
  return hcError("aborted", `${what} was aborted by the caller`);
}

/** Resolve with `p`, or reject with kind `aborted` as soon as `signal` fires. */
function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined, what: string): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortedError(what));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortedError(what));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The one field each method's callers cannot work without. Exhaustive over the methods (`hello` is
 * validated by `validateHello`), so a new method fails the typecheck until it names its field.
 */
const RESULT_FIELDS = {
  "events.subscribe": ["terminals", Array.isArray],
  "server.status": ["pid", (v) => typeof v === "number"],
  "terminal.run": ["address", (v) => typeof v === "string"],
  "terminal.get": ["address", (v) => typeof v === "string"],
  "terminal.kill": ["address", (v) => typeof v === "string"],
  "terminal.label": ["address", (v) => typeof v === "string"],
  "terminal.list": ["terminals", Array.isArray],
  "terminal.rm": ["removed", (v) => typeof v === "string"],
  "terminal.read": ["text", (v) => typeof v === "string"],
  "terminal.interrupt": ["key", (v) => typeof v === "string"],
} as const satisfies Record<
  Exclude<HcMethodName, "hello">,
  readonly [string, (v: unknown) => boolean]
>;

function assertResultShape(method: HcMethodName, result: unknown): void {
  if (method === "hello") return;
  const need = RESULT_FIELDS[method];
  if (isRecord(result) && need[1](result[need[0]])) return;
  throw hcError(
    "protocol",
    `hc answered ${method} without a valid "${need[0]}" field; update hc and pelegate to matching releases, or report it with the hc version`,
    { method },
  );
}

/** Whether hc can hold this call for long, so that it needs a connection of its own (#486). */
const heldLong = (method: HcMethodName, params: object): boolean =>
  method === "terminal.interrupt" ||
  (method === "terminal.read" && !!(params as HcReadParams).lines);

const traceOptions = (span: TraceSpan | undefined, connection: number): HcCallOptions =>
  span ? { trace: { span, connection } } : {};

function validateHello(result: unknown, socketPath: string): HcHelloResult {
  const r = result as Partial<HcHelloResult> | null;
  if (
    !r ||
    typeof r !== "object" ||
    !Array.isArray(r.methods) ||
    typeof r.generation !== "number"
  ) {
    throw hcError(
      "protocol",
      `hc at ${socketPath} answered hello with an unexpected shape; update hc and pelegate to matching releases`,
      { method: "hello" },
    );
  }
  if (r.generation !== PROTOCOL_GENERATION) {
    throw hcError(
      "incompatible",
      `hc ${r.version ?? "(unknown version)"} speaks protocol generation ${r.generation} but pelegate needs generation ${PROTOCOL_GENERATION}; install a pelegate release that matches this hc`,
      { method: "hello" },
    );
  }
  const have = new Set(r.methods);
  const missing = HC_METHODS.filter((m) => !have.has(m));
  if (missing.length > 0) {
    throw hcError(
      "incompatible",
      `hc ${r.version ?? "(unknown version)"} lacks the method(s) ${missing.join(", ")} that pelegate calls; update hc to a newer release`,
      { method: "hello" },
    );
  }
  return r as HcHelloResult;
}

function isSnapshot(p: unknown): p is { seq: number; terminals: HcTerminal[] } {
  const s = p as { seq?: unknown; terminals?: unknown } | null;
  return !!s && typeof s.seq === "number" && Array.isArray(s.terminals);
}

function isEvent(p: unknown): p is HcEvent {
  const e = p as { type?: unknown; terminal?: unknown; seq?: unknown } | null;
  return (
    !!e && typeof e.type === "string" && typeof e.terminal === "string" && typeof e.seq === "number"
  );
}

export function createHcClient(deps: HcClientDeps): HcBackend {
  return new HcClient(deps);
}

class HcClient implements HcBackend {
  readonly #deps: HcClientDeps;
  readonly #streams = new Set<EventStream>();
  #session: Promise<Session> | undefined;
  #sessionConn: HcConnection | undefined;
  /** The calls under way on a connection of their own, and those connections, for `close`. */
  readonly #ownCalls = new Set<Promise<unknown>>();
  readonly #ownConns = new Set<HcConnection>();
  #connections = 0;
  #closed = false;

  constructor(deps: HcClientDeps) {
    this.#deps = deps;
  }

  // Not traced here: `#open` records the one `hello` that each connection sends, whoever caused it,
  // and an answer from the cache sends nothing.
  async hello(signal?: AbortSignal): Promise<HcHelloResult> {
    return (await this.#ensure(signal)).hello;
  }

  serverStatus(signal?: AbortSignal): Promise<HcServerStatus> {
    return this.#request("server.status", {}, signal);
  }

  run(params: HcRunParams, signal?: AbortSignal): Promise<HcTerminal> {
    const { terminalCols, terminalRows } = this.#deps.settings;
    return this.#request(
      "terminal.run",
      {
        ...params,
        size: params.size ?? { cols: terminalCols, rows: terminalRows },
        ...this.#caller(),
      },
      signal,
    );
  }

  async get(terminal: TerminalId, signal?: AbortSignal): Promise<HcTerminal | undefined> {
    try {
      return await this.#request("terminal.get", { terminal, ...this.#caller() }, signal);
    } catch (err) {
      if (isHcError(err) && err.kind === "not_found") return undefined;
      throw err;
    }
  }

  list(params: HcListParams, signal?: AbortSignal): Promise<HcListResult> {
    return this.#request("terminal.list", params, signal);
  }

  kill(terminal: TerminalId, signal?: AbortSignal): Promise<HcTerminal> {
    return this.#request("terminal.kill", { terminal, ...this.#caller() }, signal);
  }

  rm(terminal: TerminalId, signal?: AbortSignal): Promise<HcRemoveResult> {
    return this.#request("terminal.rm", { terminal, ...this.#caller() }, signal);
  }

  label(terminal: TerminalId, labels: HcLabels, signal?: AbortSignal): Promise<HcTerminal> {
    return this.#request("terminal.label", { terminal, labels }, signal);
  }

  read(terminal: TerminalId, params: HcReadParams, signal?: AbortSignal): Promise<HcReadResult> {
    return this.#request("terminal.read", { ...params, terminal, ...this.#caller() }, signal);
  }

  interrupt(
    terminal: TerminalId,
    params: HcInterruptParams,
    signal?: AbortSignal,
  ): Promise<HcInterruptResult> {
    // hc watches for `timeout` seconds before replying, so the reply deadline must exceed it.
    const watchMs = (params.timeout ?? 0) * MS_PER_SECOND;
    return this.#request(
      "terminal.interrupt",
      { ...params, terminal },
      signal,
      this.#deps.settings.callTimeoutMs + watchMs,
    );
  }

  subscribe(filter: HcSubscribeFilter, onItem: (item: HcStreamItem) => void): HcSubscription {
    if (this.#closed) {
      queueMicrotask(() =>
        this.#safeItem(onItem, {
          kind: "disconnected",
          error: hcError("closed", "the hc client is closed; create a new client"),
        }),
      );
      return { close: () => {} };
    }
    const stream = new EventStream({
      filter,
      onItem: (item) => this.#safeItem(onItem, item),
      connect: async (signal) => {
        await this.#ensure(signal);
        return connectHc(this.#deps.endpoint.socketPath, this.#rpcDeps(), signal);
      },
      deps: this.#deps,
    });
    this.#streams.add(stream);
    stream.start();
    return {
      close: () => {
        this.#streams.delete(stream);
        void stream.close();
      },
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const streams = [...this.#streams];
    this.#streams.clear();
    const session = this.#session;
    this.#session = undefined;
    const closing: Promise<void>[] = streams.map((s) => s.close());
    if (session)
      closing.push(
        session.then(
          (s) => s.conn.close(),
          () => {},
        ),
      );
    for (const conn of this.#ownConns) closing.push(conn.close());
    // A call that is still connecting closes its socket as soon as it has one; wait for that.
    closing.push(Promise.allSettled(this.#ownCalls).then(() => {}));
    await Promise.all(closing);
  }

  #rpcDeps() {
    const { callTimeoutMs, connectTimeoutMs, maxLineBytes } = this.#deps.settings;
    return {
      clock: this.#deps.clock,
      env: this.#deps.env,
      settings: { callTimeoutMs, connectTimeoutMs, maxLineBytes },
    };
  }

  #caller(): { caller?: TerminalId } {
    const id = this.#deps.endpoint.callerTerminalId;
    return id === undefined ? {} : { caller: id };
  }

  #safeItem(onItem: (item: HcStreamItem) => void, item: HcStreamItem): void {
    try {
      onItem(item);
    } catch (err) {
      this.#deps.logger?.warn("hc subscriber threw; dropped", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** The request connection with a verified `hello`; (re)opened as needed. */
  #ensure(signal?: AbortSignal): Promise<Session> {
    if (this.#closed) {
      return Promise.reject(hcError("closed", "the hc client is closed; create a new client"));
    }
    if (!this.#session) {
      const opening = this.#open();
      this.#session = opening;
      opening.catch(() => {
        if (this.#session === opening) this.#session = undefined;
      });
    }
    return abortable(this.#session, signal, "connecting to hc");
  }

  #open(): Promise<Session> {
    return this.#dial((conn) => {
      this.#sessionConn = conn;
      conn.onClose(() => {
        // Forget this connection so the next call reconnects.
        if (this.#sessionConn === conn) {
          this.#sessionConn = undefined;
          this.#session = undefined;
        }
      });
    });
  }

  /** Connects and sends `hello`; `own` takes the connection before the `hello`. */
  #dial(own: (conn: HcConnection) => void, signal?: AbortSignal): Promise<Session> {
    const { socketPath } = this.#deps.endpoint;
    return this.#traced("hello", undefined, async (span) => {
      const conn = await connectHc(socketPath, this.#rpcDeps(), signal);
      const number = ++this.#connections;
      own(conn);
      try {
        const hello = await conn.call(
          "hello",
          {},
          {
            check: (result) => void validateHello(result, socketPath),
            ...(signal ? { signal } : {}),
            ...traceOptions(span, number),
          },
        );
        return { conn, number, hello };
      } catch (err) {
        void conn.close();
        throw err;
      }
    });
  }

  #request<K extends HcMethodName>(
    method: K,
    params: HcMethodMap[K]["params"],
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<HcMethodMap[K]["result"]> {
    const { terminal } = params as { terminal?: TerminalId };
    const apart = heldLong(method, params);
    const call = this.#traced(method, terminal, async (span) => {
      const send = (session: Session) =>
        this.#send(session, span, method, params, signal, timeoutMs);
      return apart ? this.#apart(send, signal) : send(await this.#ensure(signal));
    });
    if (apart) {
      this.#ownCalls.add(call);
      const done = () => void this.#ownCalls.delete(call);
      call.then(done, done);
    }
    return call;
  }

  /** Runs `send` on a connection opened for it and closed after it. */
  async #apart<T>(
    send: (session: Session) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (this.#closed) throw hcError("closed", "the hc client is closed; create a new client");
    let conn: HcConnection | undefined;
    try {
      const session = await this.#dial((opened) => {
        conn = opened;
        this.#ownConns.add(opened);
        if (this.#closed) void opened.close();
      }, signal);
      return await send(session);
    } finally {
      if (conn) {
        await conn.close();
        this.#ownConns.delete(conn);
      }
    }
  }

  #send<K extends HcMethodName>(
    { conn, number }: Session,
    span: TraceSpan | undefined,
    method: K,
    params: HcMethodMap[K]["params"],
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<HcMethodMap[K]["result"]> {
    return conn.call(method, params, {
      check: (result) => {
        assertResultShape(method, result);
        if (method === "terminal.run")
          report(span, (s) => s.add({ terminal: (result as HcTerminal).address }));
      },
      ...(signal ? { signal } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...traceOptions(span, number),
    });
  }

  /**
   * Runs `fn` inside a span that starts before any wait for the connection. The connection ends the
   * span of a call that succeeds (`HcCallTrace`); every failure ends it here.
   */
  async #traced<T>(
    method: HcMethodName,
    terminal: TerminalId | undefined,
    fn: (span: TraceSpan | undefined) => Promise<T>,
  ): Promise<T> {
    const span = this.#startSpan(method, terminal);
    try {
      return await fn(span);
    } catch (err) {
      const kind = isHcError(err) ? err.kind : undefined;
      report(span, (s) => s.end(kind === "aborted" ? "aborted" : "error", kind));
      throw err;
    }
  }

  #startSpan(method: HcMethodName, terminal: TerminalId | undefined): TraceSpan | undefined {
    try {
      return this.#deps.trace?.start(
        `hc.${method}`,
        terminal === undefined ? undefined : { terminal },
      );
    } catch {
      return undefined; // Tracing is best-effort, like `report`.
    }
  }
}

interface StreamOptions {
  filter: HcSubscribeFilter;
  onItem(item: HcStreamItem): void;
  connect(signal: AbortSignal): Promise<HcConnection>;
  deps: HcClientDeps;
}

/** One subscription: its connection, watchdog and reconnect loop. */
class EventStream {
  readonly #o: StreamOptions;
  readonly #abort = new AbortController();
  #closed = false;
  #conn: HcConnection | undefined;
  #watchdog: TimerHandle | undefined;
  #attempt = 0;
  #inOutage = false;
  #seen = false;
  #loop: Promise<void> | undefined;

  constructor(options: StreamOptions) {
    this.#o = options;
  }

  start(): void {
    this.#loop = this.#run();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    this.#watchdog?.cancel();
    await this.#conn?.close();
    await this.#loop;
  }

  #emit(item: HcStreamItem): void {
    if (!this.#closed) this.#o.onItem(item);
  }

  async #run(): Promise<void> {
    const { clock, settings } = this.#o.deps;
    while (!this.#closed) {
      const ended = await this.#session().catch(asHcError);
      this.#watchdog?.cancel();
      if (this.#closed) return;
      if (!this.#inOutage) {
        this.#inOutage = true;
        this.#emit({ kind: "disconnected", error: ended });
      }
      const delay = Math.min(
        settings.eventReconnectMs * settings.eventReconnectBackoffFactor ** this.#attempt,
        settings.eventReconnectMaxMs,
      );
      this.#attempt++;
      try {
        await clock.sleep(delay, this.#abort.signal);
      } catch {
        return;
      }
    }
  }

  /** Runs one connection to its end; resolves with why it ended, rejects when it never started. */
  async #session(): Promise<HcError> {
    const { clock, settings, logger } = this.#o.deps;
    const conn = await this.#o.connect(this.#abort.signal);
    this.#conn = conn;
    let ready = false;
    const queue: Array<[string, unknown]> = [];
    let endSession!: (reason: HcError) => void;
    const ended = new Promise<HcError>((res) => (endSession = res));
    conn.onClose((reason) => endSession(reason));

    const arm = () => {
      this.#watchdog?.cancel();
      this.#watchdog = clock.setTimeout(() => {
        endSession(
          hcError(
            "timeout",
            `no heartbeat from hc within hc.heartbeatGraceMs (${settings.heartbeatGraceMs} ms); reconnecting, raise hc.heartbeatGraceMs if hc is only slow`,
            { method: "events.subscribe" },
          ),
        );
        void conn.close();
      }, settings.heartbeatGraceMs);
    };
    const handle = (method: string, params: unknown) => {
      if (method === "event" && isEvent(params)) this.#emit({ kind: "event", event: params });
      else if (method === "missed" && isSnapshot(params)) {
        this.#emit({
          kind: "snapshot",
          reason: "missed",
          seq: params.seq,
          terminals: params.terminals,
        });
      } else if (method === "missed" || method === "event") {
        endSession(
          hcError(
            "protocol",
            `hc sent a malformed ${method} notification; reconnecting, report it with the hc version`,
            { method: "events.subscribe" },
          ),
        );
        void conn.close();
      } else if (method !== "heartbeat") {
        logger?.debug("hc event connection ignored a notification", { method });
      }
    };
    conn.onNotification((method, params) => {
      arm();
      if (ready) handle(method, params);
      else queue.push([method, params]);
    });

    try {
      arm();
      const result = await conn.call("events.subscribe", this.#o.filter, {
        signal: this.#abort.signal,
      });
      if (!isSnapshot(result)) {
        throw hcError(
          "protocol",
          "hc answered events.subscribe without a snapshot; update hc and pelegate to matching releases",
          { method: "events.subscribe" },
        );
      }
      this.#attempt = 0;
      this.#inOutage = false;
      this.#emit({
        kind: "snapshot",
        reason: this.#seen ? "reconnect" : "initial",
        seq: result.seq,
        terminals: result.terminals,
      });
      this.#seen = true;
      ready = true;
      for (const [m, p] of queue.splice(0)) handle(m, p);
    } catch (err) {
      this.#watchdog?.cancel();
      void conn.close();
      throw asHcError(err);
    }
    const reason = await ended;
    this.#watchdog?.cancel();
    void conn.close();
    return reason;
  }
}
