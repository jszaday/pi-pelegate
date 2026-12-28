// The herdr-core (hc) port: only the methods pelegate uses, with request and result shapes taken
// from the vendored OpenRPC schema (test/fixtures/hc.openrpc.json, hc 0.1.23). Field names keep the
// wire spelling (snake_case) so the contract tests can check every field we read against the
// schema without a mapping table. Result types list only the fields pelegate reads; the wire
// carries more.
//
// Decision: the runtime method-name table `HC_METHODS` lives in backend/ (typed
// `readonly HcMethodName[]`), not here, because ports/ is types-only and PORT_VALUE_ALLOWLIST is
// empty. `HcMethodMap` below is its single type-level source.

import type { Env } from "./runtime.ts";

/**
 * A terminal address as hc returns it: `t7` on this core, `<machine>/t7` on a core connected
 * through `hc machine add` (usually another machine, but it can be a second core on this one).
 */
export type TerminalId = string;

/** Free-form `key=value` labels. In `terminal.label`, an empty value removes the key. */
export type HcLabels = Readonly<Record<string, string>>;

/** OSC 7501 state words. hc does not interpret them, so unknown words are kept as strings. */
export type HcStatusState = "idle" | "working" | "done" | "blocked" | "error" | (string & {});

/** The program's own status report (schema `Status`). */
export interface HcStatus {
  state: HcStatusState;
  app?: string;
  /** For `blocked`: `permission`, `question` or `auth`, when the program said. */
  kind?: string | null;
  msg?: string;
  title?: string;
}

/** Schema `Foreground`: the single foreground process. */
export interface HcForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

/** Why a terminal's program ended (schema `Terminal.reason`). */
export type HcFinishReason =
  | "exited"
  | "killed"
  | "server_stop"
  | "host_shutdown"
  | "signaled"
  | "holder_lost"
  | "stopped_by_restart"
  | "spawn_pending"
  | (string & {});

/** Schema `Terminal`, restricted to the fields pelegate reads. */
export interface HcTerminal {
  address: TerminalId;
  labels: HcLabels;
  argv: string[];
  cwd: string;
  state: "live" | "finished";
  created_ms: number;
  pid?: number | null;
  /** May name a dead terminal when the child was launched with `outlive_parent`; never trust it. */
  parent?: TerminalId | null;
  status?: HcStatus | null;
  status_ms?: number | null;
  turn?: number;
  title?: string;
  foreground?: HcForeground | null;
  exit_code?: number | null;
  signal?: number | null;
  reason?: HcFinishReason | null;
  finished_ms?: number | null;
}

export interface HcCoreInfo {
  id: string;
  name: string;
}

/** Schema `HelloResult`. */
export interface HcHelloResult {
  generation: number;
  version: string;
  core: HcCoreInfo;
  framed: boolean;
  features: string[];
  methods: string[];
}

/** Schema `StatusResult`. */
export interface HcServerStatus {
  core: HcCoreInfo;
  version: string;
  pid: number;
  uptime_ms: number;
  live: number;
  finished: number;
}

/** Schema `InitialSize`. */
export interface HcInitialSize {
  cols: number;
  rows: number;
}

/**
 * `terminal.run` parameters pelegate sends (design section 4.3). `caller` is not here: the client
 * fills it from the resolved endpoint's trusted terminal id on every request that accepts it.
 */
export interface HcRunParams {
  argv: string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  labels: HcLabels;
  /** The owner's HC_TERMINAL_ID; omitted for an owner outside hc. */
  parent?: TerminalId;
  outlive_parent: boolean;
  no_notify: boolean;
  size?: HcInitialSize;
}

export interface HcListParams {
  /** Include finished terminals. Always true for recovery and stop verification. */
  all?: boolean;
  /** Only terminals carrying all of these labels. */
  labels?: HcLabels;
}

/** Schema `MachineView`: another core added to this one, and its connection now. */
export interface HcMachine {
  /** What this core calls it: `laptop` in `laptop/t7`. */
  name: string;
  state: "connecting" | "connected" | "needs_login" | "unreachable" | (string & {});
}

/** Schema `ListResult`. */
export interface HcListResult {
  /** This core's terminals, then those of each connected machine. */
  terminals: HcTerminal[];
  hidden_finished: number;
  /** Optional here although the schema requires it: the client does not check it, and a core without the feature omits it. */
  machines?: HcMachine[];
}

/** Schema `RemoveResult`. */
export interface HcRemoveResult {
  removed: TerminalId;
}

export interface HcReadParams {
  /** Lines of history above the screen. */
  lines?: number;
}

/** Schema `ReadResult`. When `complete` is false the text is partial; `why` says why. */
export interface HcReadResult {
  text: string;
  complete: boolean;
  how: string;
  why?: string | null;
}

export interface HcInterruptParams {
  /** Seconds hc watches for an effect (hc's default is 10). */
  timeout?: number;
}

/**
 * Schema `InterruptResult`. Observed: `{key:"esc", outcome:"stopped"}` for a status-reporting pi,
 * `{key:"ctrl+c", outcome:"exited"}` for a plain process.
 */
export interface HcInterruptResult {
  key: string;
  outcome: "stopped" | "exited" | (string & {});
}

/** `events.subscribe` filter. `children_of` is deliberately absent (design section 4.6). */
export interface HcSubscribeFilter {
  terminal?: TerminalId;
  labels?: HcLabels;
}

/** Fact-change event types hc publishes. */
export type HcEventType =
  | "created"
  | "lost"
  | "restarted"
  | "keep"
  | "finished"
  | "removed"
  | "status"
  | "turn"
  | "title"
  | "labels"
  | "size"
  | "foreground";

/** One `{method:"event"}` notification's params. `data` is narrowed per type where we read it. */
export type HcEvent =
  | { type: "status"; terminal: TerminalId; seq: number; data: { status: HcStatus | null } }
  | { type: "turn"; terminal: TerminalId; seq: number; data: { state?: string; turn: number } }
  | {
      type: "finished";
      terminal: TerminalId;
      seq: number;
      data: { reason?: HcFinishReason | null; exit_code?: number | null; signal?: number | null };
    }
  | { type: "labels"; terminal: TerminalId; seq: number; data: { labels?: HcLabels } }
  | {
      type: Exclude<HcEventType, "status" | "turn" | "finished" | "labels">;
      terminal: TerminalId;
      seq: number;
      data: Readonly<Record<string, unknown>>;
    };

/**
 * What a subscriber receives. The client handles hc's `heartbeat` and `missed` notifications
 * itself (they are notification methods, not event types) and surfaces their effects here:
 * - `snapshot`: the matching terminals, sent first, again after `missed`, and after a reconnect.
 *   Consumers replace their view with it rather than merging.
 * - `event`: one fact change, in hc's order.
 * - `disconnected`: the event connection dropped or its heartbeat lapsed; the client is
 *   reconnecting with capped backoff and will send a fresh `snapshot`.
 */
export type HcStreamItem =
  | {
      kind: "snapshot";
      reason: "initial" | "missed" | "reconnect";
      seq: number;
      terminals: HcTerminal[];
    }
  | { kind: "event"; event: HcEvent }
  | { kind: "disconnected"; error: HcError };

export interface HcSubscription {
  /** Stop receiving items and close the event connection when no subscription is left. Idempotent. */
  close(): void;
}

/** Error kinds hc reports in `error.data.kind`, plus client-side kinds. */
export type HcErrorKind =
  // From hc (schema).
  | "not_found"
  | "live"
  | "finished"
  | "invalid_params"
  | "unavailable"
  | "spawn_failed"
  | "name_taken"
  | "unsupported_generation"
  | "needs_framed"
  | "needs_update"
  | "internal"
  | "io"
  // Client side.
  /** The socket is missing or refused; the action is `hc server start`. */
  | "connect"
  /** The request exceeded `hc.callTimeoutMs`. */
  | "timeout"
  /** The caller's AbortSignal fired. */
  | "aborted"
  /** `hello` reported another generation or lacks a method in HcMethodMap. */
  | "incompatible"
  /** A malformed frame or result. */
  | "protocol"
  /** PELEGATE_TEST=1 and the socket is outside os.tmpdir(). */
  | "guard"
  /** The resolved socket path, or its `.holder.<8hex>.sock` sibling, exceeds the platform's `sun_path` limit (104 bytes on macOS and the BSDs, 108 elsewhere, each counting the NUL). */
  | "path_too_long"
  | "closed";

/**
 * The shape of every error the backend throws. The backend throws an `Error` whose `name` is
 * `"HcError"` and that carries these fields; consumers outside backend/ recognise it structurally
 * (`err instanceof Error && err.name === "HcError"`), since they may not import backend/.
 * `message` states the cause and the action, such as "hc is not running at <path>; run
 * `hc server start`".
 */
export interface HcError extends Error {
  readonly name: "HcError";
  readonly kind: HcErrorKind;
  /** The JSON-RPC method, when the error came from a call. */
  readonly method?: HcMethodName;
  /** hc's own hint, such as "kill it first". */
  readonly hint?: string;
}

/**
 * Every method pelegate calls, with the params it sends and the result it reads. The contract
 * tests validate both against the OpenRPC fixture; the backend asserts at `hello` that every key
 * appears in the core's method list.
 */
export interface HcMethodMap {
  hello: { params: Record<string, never>; result: HcHelloResult };
  "server.status": { params: Record<string, never>; result: HcServerStatus };
  "terminal.run": { params: HcRunParams & { caller?: TerminalId }; result: HcTerminal };
  "terminal.get": { params: { terminal: TerminalId; caller?: TerminalId }; result: HcTerminal };
  "terminal.list": { params: HcListParams; result: HcListResult };
  "terminal.kill": { params: { terminal: TerminalId; caller?: TerminalId }; result: HcTerminal };
  "terminal.rm": { params: { terminal: TerminalId; caller?: TerminalId }; result: HcRemoveResult };
  "terminal.label": { params: { terminal: TerminalId; labels: HcLabels }; result: HcTerminal };
  "terminal.read": {
    params: HcReadParams & { terminal: TerminalId; caller?: TerminalId };
    result: HcReadResult;
  };
  "terminal.interrupt": {
    params: HcInterruptParams & { terminal: TerminalId };
    result: HcInterruptResult;
  };
  "events.subscribe": {
    params: HcSubscribeFilter;
    result: { seq: number; terminals: HcTerminal[] };
  };
}

export type HcMethodName = keyof HcMethodMap;

/**
 * The hc client. One instance per pi process; it holds a request connection and, while any
 * subscription is open, an event connection (a subscribed connection serves no requests). A call that
 * hc can hold for long (a read with history, `interrupt`) has a connection of its own while it runs.
 * Every request method rejects with an `HcError`; an aborted `signal` rejects with kind `aborted`.
 */
export interface HcBackend {
  /** Connects if needed and checks generation 1 and the method list. Cached after the first success. */
  hello(signal?: AbortSignal): Promise<HcHelloResult>;
  serverStatus(signal?: AbortSignal): Promise<HcServerStatus>;
  run(params: HcRunParams, signal?: AbortSignal): Promise<HcTerminal>;
  /** Resolves `undefined` when hc reports `not_found` (the terminal was removed). */
  get(terminal: TerminalId, signal?: AbortSignal): Promise<HcTerminal | undefined>;
  list(params: HcListParams, signal?: AbortSignal): Promise<HcListResult>;
  /** SIGHUP. A no-op that returns the record when the terminal already finished. */
  kill(terminal: TerminalId, signal?: AbortSignal): Promise<HcTerminal>;
  /** Rejects with kind `live` while the terminal runs; kill and wait for `finished` first. */
  rm(terminal: TerminalId, signal?: AbortSignal): Promise<HcRemoveResult>;
  /** Sets labels; an empty value removes that key. */
  label(terminal: TerminalId, labels: HcLabels, signal?: AbortSignal): Promise<HcTerminal>;
  read(terminal: TerminalId, params: HcReadParams, signal?: AbortSignal): Promise<HcReadResult>;
  interrupt(
    terminal: TerminalId,
    params: HcInterruptParams,
    signal?: AbortSignal,
  ): Promise<HcInterruptResult>;
  /**
   * Subscribe to matching terminals. Returns at once; the first item is the `initial` snapshot.
   * `onItem` must not throw; the client logs and drops a throwing listener's error.
   */
  subscribe(filter: HcSubscribeFilter, onItem: (item: HcStreamItem) => void): HcSubscription;
  /** Close every connection and subscription. Idempotent. */
  close(): Promise<void>;
}

/** Inputs to endpoint resolution (design section 4.1, amendment F8). */
export interface HcEndpointInput {
  env: Env;
  /** The `hc.socketPath` setting; empty means "not set". */
  socketPathSetting: string;
  /** The process uid, for the `/run/user/<uid>/herdr-core` fallback. */
  uid: number;
  /** `process.platform`, for the platform's Unix socket path limit. */
  platform: NodeJS.Platform;
}

/** Where a resolved socket came from, for messages and `/pelegate`. */
export type HcEndpointSource =
  | "setting"
  | "HC_TERMINAL_SOCKET"
  | "HC_SOCKET"
  | "config"
  | "runtime-dir";

export interface HcEndpoint {
  socketPath: string;
  source: HcEndpointSource;
  /**
   * HC_TERMINAL_ID, present only when HC_TERMINAL_SOCKET equals `socketPath`. Sent as `caller`
   * and used as `parent` for launched children.
   */
  callerTerminalId?: TerminalId;
}
