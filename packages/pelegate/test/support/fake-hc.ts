// In-memory herdr-core backend for tests: a scripted state machine behind the frozen `HcBackend`
// port. It never opens a socket. Terminals carry the wire shape (schema `Terminal`) so the contract
// tests can validate what it returns against test/fixtures/hc.openrpc.json.
//
// Every port method funnels through `call()`, which (1) logs the wire method and params, (2)
// rejects a method absent from the vendored fixture (amendment A10 negative control), (3) applies
// injected failures, then (4) runs the handler. Subscriber callbacks run synchronously, except the
// `initial` snapshot, which arrives on a microtask because the port says `subscribe` returns first.

import { readFileSync } from "node:fs";
import type {
  HcBackend,
  HcError,
  HcErrorKind,
  HcEvent,
  HcFinishReason,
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
  HcStatus,
  HcStreamItem,
  HcSubscribeFilter,
  HcSubscription,
  HcTerminal,
  TerminalId,
} from "../../src/ports/hc.ts";

const FIXTURE_URL = new URL("../fixtures/hc.openrpc.json", import.meta.url);

/** Method names in the vendored fixture, in fixture order. */
export function fixtureMethodNames(): string[] {
  const doc = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as { methods: { name: string }[] };
  return doc.methods.map((m) => m.name);
}

/** Build an `HcError` the way the real backend does: an `Error` named "HcError" with fields. */
export function makeHcError(
  kind: HcErrorKind,
  message: string,
  extra: { method?: HcMethodName; hint?: string } = {},
): HcError {
  const err = new Error(message) as Error & {
    kind: HcErrorKind;
    method?: HcMethodName;
    hint?: string;
  };
  err.name = "HcError";
  err.kind = kind;
  if (extra.method !== undefined) err.method = extra.method;
  if (extra.hint !== undefined) err.hint = extra.hint;
  return err as unknown as HcError;
}

/** How a fake terminal's program answers `terminal.interrupt`. */
export type FakeProgramKind = "pi" | "plain" | "stuck";

export interface FakeHcOptions {
  /** Millisecond clock for `created_ms` and friends. Defaults to a counter that advances 1 per read. */
  now?: () => number;
  /** Picks the program kind from argv at `run`. Default: argv[0]'s basename starting with "pi" is `pi`. */
  programFor?: (argv: readonly string[]) => FakeProgramKind;
  /** Core id reported by `hello` and `server.status`. */
  coreId?: string;
}

/** One logged request: the wire method and the by-name params the client would send. */
export interface FakeHcCall {
  method: string;
  params: Record<string, unknown>;
}

export interface FakeHcFailure {
  kind: HcErrorKind;
  message?: string;
  hint?: string;
}

interface Slot {
  term: HcTerminal & Record<string, unknown>;
  program: FakeProgramKind;
  /** All the program wrote; the last `screenRows` lines are on its screen, the rest is history. */
  readText: string;
  screenRows: number;
  readComplete: boolean;
  readWhy: string | null;
  /** Wire-visible `outlive_parent` as given at run. */
  outliveParent: boolean;
}

interface Sub {
  filter: HcSubscribeFilter;
  onItem: (item: HcStreamItem) => void;
  closed: boolean;
}

export class FakeHc implements HcBackend {
  /** Every request made, in order (including rejected ones). */
  readonly calls: FakeHcCall[] = [];
  closed = false;
  connected = true;
  /** Terminals that survive a kill: hc acknowledges it, and the terminal stays live. */
  readonly unkillable = new Set<TerminalId>();

  readonly #methods: ReadonlySet<string>;
  readonly #slots = new Map<TerminalId, Slot>();
  readonly #subs = new Set<Sub>();
  readonly #failures = new Map<string, { failure: FakeHcFailure; remaining: number }[]>();
  readonly #now: () => number;
  readonly #programFor: (argv: readonly string[]) => FakeProgramKind;
  readonly #machines = new Map<string, { state: string; terminals: HcTerminal[] }>();
  #coreId: string;
  #nextTerminal = 1;
  #tick = 1_000;
  #seq = 0;

  constructor(options: FakeHcOptions = {}) {
    this.#methods = new Set(fixtureMethodNames());
    this.#now = options.now ?? (() => (this.#tick += 1));
    this.#programFor =
      options.programFor ??
      ((argv) => ((argv[0] ?? "").split("/").pop()!.startsWith("pi") ? "pi" : "plain"));
    this.#coreId = options.coreId ?? "fake-core";
  }

  // ---- failure injection ------------------------------------------------------------------

  /** Fail the next `times` (default 1) calls of `method` with an `HcError`. */
  failOnce(method: string, failure: FakeHcFailure, times = 1): void {
    this.#queueFailure(method, failure, times);
  }

  /** Fail every call of `method` until `clearFailures`. */
  failAlways(method: string, failure: FakeHcFailure): void {
    this.#queueFailure(method, failure, Number.POSITIVE_INFINITY);
  }

  clearFailures(method?: string): void {
    if (method === undefined) this.#failures.clear();
    else this.#failures.delete(method);
  }

  #queueFailure(method: string, failure: FakeHcFailure, remaining: number): void {
    const list = this.#failures.get(method) ?? [];
    list.push({ failure, remaining });
    this.#failures.set(method, list);
  }

  // ---- scripting the world ----------------------------------------------------------------

  /** Call log filtered to one wire method. */
  callsTo(method: string): FakeHcCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Current record of a terminal, or undefined. */
  peek(id: TerminalId): HcTerminal | undefined {
    const slot = this.#slots.get(id);
    return slot && this.#snapshotOf(slot);
  }

  /** The live terminal whose program hc reports under `pid`, or undefined. */
  byPid(pid: number): HcTerminal | undefined {
    for (const slot of this.#slots.values())
      if (slot.term.pid === pid && slot.term.state === "live") return this.#snapshotOf(slot);
    return undefined;
  }

  /**
   * The program reports a status (OSC 7501); emits a `status` event. Like real hc (measured: an
   * Esc to an idle pi changes nothing), `status_ms` moves only when the state word changes.
   */
  setStatus(id: TerminalId, status: HcStatus | null): void {
    const slot = this.#require(id);
    if (slot.term.status?.state !== status?.state || slot.term.status_ms == null)
      slot.term.status_ms = this.#now();
    slot.term.status = status;
    slot.term.reported = status !== null || slot.term.reported === true;
    this.#publish(id, { type: "status", terminal: id, seq: 0, data: { status } });
  }

  /** The program finishes a turn: `turn` increments; emits a `turn` event. */
  bumpTurn(id: TerminalId, state = "idle"): void {
    const slot = this.#require(id);
    slot.term.turn = (slot.term.turn ?? 0) + 1;
    this.#publish(id, {
      type: "turn",
      terminal: id,
      seq: 0,
      data: { state, turn: slot.term.turn },
    });
  }

  setTitle(id: TerminalId, title: string): void {
    this.#require(id).term.title = title;
    this.#publish(id, { type: "title", terminal: id, seq: 0, data: { title } });
  }

  /** Script the terminal's output; `screenRows` defaults to the terminal's rows. */
  setReadText(
    id: TerminalId,
    text: string,
    opts: { complete?: boolean; why?: string | null; screenRows?: number } = {},
  ): void {
    const slot = this.#require(id);
    slot.readText = text;
    slot.screenRows = opts.screenRows ?? (slot.term.rows as number);
    slot.readComplete = opts.complete ?? true;
    slot.readWhy = opts.why ?? null;
  }

  setProgram(id: TerminalId, program: FakeProgramKind): void {
    this.#require(id).program = program;
  }

  /** The program ends by itself (not via `kill`). Children that must not outlive it are killed. */
  exit(id: TerminalId, opts: { exit_code?: number; reason?: HcFinishReason } = {}): void {
    this.#finish(id, opts.reason ?? "exited", opts.exit_code ?? 0, null);
  }

  /**
   * The core restarts under a new id: it knows none of the old terminals, and event subscribers
   * see a disconnect followed by a fresh snapshot, as after a real reconnect.
   */
  restartCore(coreId: string): void {
    this.disconnect();
    this.#coreId = coreId;
    this.#slots.clear();
    this.reconnect();
  }

  /**
   * Another core added to this one: `terminals` (a live terminal of any fake) are listed as
   * `<name>/<address>` while `state` is `connected`. Call again to change it.
   */
  setMachine(name: string, state: string, terminals: readonly HcTerminal[] = []): void {
    this.#machines.set(name, {
      state,
      terminals: terminals.map((t) => ({ ...t, address: `${name}/${t.address}` })),
    });
  }

  // ---- event stream scripting -------------------------------------------------------------

  /** Inject an event to matching live subscribers; `seq` is stamped when omitted. */
  emit(event: Omit<HcEvent, "seq"> & { seq?: number }): HcEvent {
    const full = { ...event, seq: event.seq ?? ++this.#seq } as HcEvent;
    this.#deliver(full);
    return full;
  }

  /** hc sent `missed`: every subscriber gets a fresh snapshot with reason "missed". */
  injectMissed(): void {
    for (const sub of this.#subs) this.#sendSnapshot(sub, "missed");
  }

  /** The event connection drops: subscribers get `disconnected` and miss events until `reconnect`. */
  disconnect(error?: HcError): void {
    this.connected = false;
    const err =
      error ??
      makeHcError("closed", "hc event connection dropped; the client reconnects on its own");
    for (const sub of this.#subs) if (!sub.closed) sub.onItem({ kind: "disconnected", error: err });
  }

  /** The event connection is back: every subscriber gets a snapshot with reason "reconnect". */
  reconnect(): void {
    this.connected = true;
    for (const sub of this.#subs) this.#sendSnapshot(sub, "reconnect");
  }

  // ---- HcBackend --------------------------------------------------------------------------

  hello(signal?: AbortSignal): Promise<HcHelloResult> {
    return this.call("hello", {}, signal, () => ({
      generation: 1,
      version: "0.1.23",
      core: { id: this.#coreId, name: "fake" },
      framed: false,
      features: [],
      methods: [...this.#methods],
    }));
  }

  serverStatus(signal?: AbortSignal): Promise<HcServerStatus> {
    return this.call("server.status", {}, signal, () => {
      const all = [...this.#slots.values()];
      return {
        core: { id: this.#coreId, name: "fake" },
        version: "0.1.23",
        pid: 1,
        uptime_ms: this.#now(),
        holders: [],
        live: all.filter((s) => s.term.state === "live").length,
        finished: all.filter((s) => s.term.state === "finished").length,
      } as HcServerStatus;
    });
  }

  run(params: HcRunParams, signal?: AbortSignal): Promise<HcTerminal> {
    return this.call("terminal.run", { ...params }, signal, () => {
      if (params.argv.length === 0) {
        throw this.#err("invalid_params", "terminal.run", "argv is empty; pass the program to run");
      }
      if (params.parent !== undefined && !this.#slots.has(params.parent)) {
        throw this.#err(
          "not_found",
          "terminal.run",
          `parent ${params.parent} does not exist; launch from a live terminal or omit parent`,
        );
      }
      const address = `t${this.#nextTerminal++}`;
      const term: HcTerminal & Record<string, unknown> = {
        address,
        labels: { ...params.labels },
        argv: [...params.argv],
        cwd: params.cwd,
        state: "live",
        created_ms: this.#now(),
        screen: "exact",
        cols: params.size?.cols ?? 80,
        rows: params.size?.rows ?? 24,
        pid: 1000 + this.#nextTerminal,
        parent: params.parent ?? null,
        status: null,
        status_ms: null,
        turn: 0,
        title: "",
        foreground: {
          pid: 1000 + this.#nextTerminal,
          name: params.argv[0]!.split("/").pop()!,
          argv: [...params.argv],
          cwd: params.cwd,
        },
        exit_code: null,
        signal: null,
        reason: null,
        finished_ms: null,
        die_with_parent: !params.outlive_parent,
        notify: !params.no_notify,
        reported: false,
      };
      this.#slots.set(address, {
        term,
        program: this.#programFor(params.argv),
        readText: "",
        screenRows: term.rows as number,
        readComplete: true,
        readWhy: null,
        outliveParent: params.outlive_parent,
      });
      this.#publish(address, { type: "created", terminal: address, seq: 0, data: {} });
      return this.#snapshotOf(this.#slots.get(address)!);
    });
  }

  get(terminal: TerminalId, signal?: AbortSignal): Promise<HcTerminal | undefined> {
    return this.call("terminal.get", { terminal }, signal, () => {
      const slot = this.#slots.get(terminal);
      return slot && this.#snapshotOf(slot);
    }) as Promise<HcTerminal | undefined>;
  }

  list(params: HcListParams, signal?: AbortSignal): Promise<HcListResult> {
    return this.call("terminal.list", { ...params }, signal, () => {
      const wanted = Object.entries(params.labels ?? {});
      const matching = [...this.#slots.values()].filter((s) =>
        wanted.every(([k, v]) => s.term.labels[k] === v),
      );
      const shown = matching.filter((s) => params.all === true || s.term.state === "live");
      return {
        terminals: [
          ...shown.map((s) => this.#snapshotOf(s)),
          ...[...this.#machines.values()].flatMap(({ state, terminals }) =>
            state === "connected"
              ? terminals.filter((t) => wanted.every(([k, v]) => t.labels[k] === v))
              : [],
          ),
        ],
        hidden_finished: matching.length - shown.length,
        machines: [...this.#machines].map(([name, { state }]) => ({
          name,
          state,
          target: name,
          id: `core-${name}`,
          host: name,
          version: "0.1.23",
        })),
      } as HcListResult;
    });
  }

  kill(terminal: TerminalId, signal?: AbortSignal): Promise<HcTerminal> {
    return this.call("terminal.kill", { terminal }, signal, () => {
      const slot = this.#lookup(terminal, "terminal.kill");
      if (slot.term.state === "live" && !this.unkillable.has(terminal))
        this.#finish(terminal, "killed", null, 1);
      return this.#snapshotOf(slot);
    });
  }

  rm(terminal: TerminalId, signal?: AbortSignal): Promise<HcRemoveResult> {
    return this.call("terminal.rm", { terminal }, signal, () => {
      const slot = this.#lookup(terminal, "terminal.rm");
      if (slot.term.state === "live") {
        throw this.#err(
          "live",
          "terminal.rm",
          `${terminal} is still running; kill it and wait for it to finish before removing`,
          "kill it first",
        );
      }
      this.#publish(terminal, { type: "removed", terminal, seq: 0, data: {} });
      this.#slots.delete(terminal);
      return { removed: terminal };
    });
  }

  label(terminal: TerminalId, labels: HcLabels, signal?: AbortSignal): Promise<HcTerminal> {
    return this.call("terminal.label", { terminal, labels: { ...labels } }, signal, () => {
      const slot = this.#lookup(terminal, "terminal.label");
      const next = { ...slot.term.labels };
      for (const [k, v] of Object.entries(labels)) {
        if (v === "") delete next[k];
        else next[k] = v;
      }
      slot.term.labels = next;
      this.#publish(terminal, {
        type: "labels",
        terminal,
        seq: 0,
        data: { labels: { ...next } },
      });
      return this.#snapshotOf(slot);
    });
  }

  read(terminal: TerminalId, params: HcReadParams, signal?: AbortSignal): Promise<HcReadResult> {
    return this.call("terminal.read", { terminal, ...params }, signal, () => {
      const slot = this.#lookup(terminal, "terminal.read");
      // The screen plus `lines` of history above it, as hc does; no `lines` means the screen only.
      const rows = slot.screenRows + (params.lines ?? 0);
      const text = slot.readText.split("\n").slice(-rows).join("\n");
      return { text, complete: slot.readComplete, how: "screen", why: slot.readWhy };
    });
  }

  interrupt(
    terminal: TerminalId,
    params: HcInterruptParams,
    signal?: AbortSignal,
  ): Promise<HcInterruptResult> {
    return this.call("terminal.interrupt", { terminal, ...params }, signal, () => {
      const slot = this.#lookup(terminal, "terminal.interrupt");
      if (slot.term.state !== "live") {
        throw this.#err(
          "finished",
          "terminal.interrupt",
          `${terminal} already finished; read its result instead of interrupting`,
        );
      }
      switch (slot.program) {
        case "pi":
          this.setStatus(terminal, { ...slot.term.status, state: "idle" });
          return { key: "esc", outcome: "stopped" };
        case "plain":
          this.#finish(terminal, "exited", 130, null);
          return { key: "ctrl+c", outcome: "exited" };
        case "stuck":
          return { key: "esc", outcome: "still_working" };
      }
    });
  }

  subscribe(filter: HcSubscribeFilter, onItem: (item: HcStreamItem) => void): HcSubscription {
    const sub: Sub = { filter: { ...filter }, onItem, closed: false };
    this.calls.push({ method: "events.subscribe", params: { ...filter } });
    this.#subs.add(sub);
    queueMicrotask(() => {
      if (!sub.closed) this.#sendSnapshot(sub, "initial");
    });
    return {
      close: () => {
        sub.closed = true;
        this.#subs.delete(sub);
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const sub of this.#subs) sub.closed = true;
    this.#subs.clear();
  }

  /**
   * Send an arbitrary wire method through the same gate as the port methods. A method absent from
   * the vendored fixture rejects with kind `incompatible`; a present one with no scripted handler
   * rejects with kind `unavailable`.
   */
  rawCall(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<never> {
    return this.call(method, params, signal, () => {
      throw this.#err(
        "unavailable",
        method as HcMethodName,
        `the fake does not script ${method}; add a handler to test/support/fake-hc.ts`,
      );
    });
  }

  // ---- internals --------------------------------------------------------------------------

  /** Run one request through logging, the fixture gate and failure injection. */
  call<M extends HcMethodName, R extends HcMethodMap[M]["result"]>(
    method: M,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    handler: () => R,
  ): Promise<R>;
  call(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    handler: () => unknown,
  ): Promise<never>;
  async call(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    handler: () => unknown,
  ): Promise<unknown> {
    this.calls.push({ method, params });
    if (this.closed) {
      throw makeHcError(
        "closed",
        `hc backend is closed; create a new client before calling ${method}`,
      );
    }
    if (signal?.aborted) throw makeHcError("aborted", `${method} was aborted by the caller`);
    if (!this.#methods.has(method)) {
      throw makeHcError(
        "incompatible",
        `${method} is not in the vendored hc schema (test/fixtures/hc.openrpc.json); use a method hc 0.1.23 defines or refresh the fixture with \`npm run hc:schema\``,
      );
    }
    const injected = this.#takeFailure(method);
    if (injected) {
      throw makeHcError(
        injected.kind,
        injected.message ?? `injected ${injected.kind} failure for ${method}`,
        { method: method as HcMethodName, hint: injected.hint },
      );
    }
    return handler();
  }

  #takeFailure(method: string): FakeHcFailure | undefined {
    const list = this.#failures.get(method);
    const head = list?.[0];
    if (!list || !head) return undefined;
    head.remaining -= 1;
    if (head.remaining <= 0) list.shift();
    return head.failure;
  }

  #err(kind: HcErrorKind, method: string, message: string, hint?: string): HcError {
    return makeHcError(kind, message, { method: method as HcMethodName, hint });
  }

  #lookup(id: TerminalId, method: string): Slot {
    const slot = this.#slots.get(id);
    if (!slot) {
      throw this.#err(
        "not_found",
        method,
        `terminal ${id} does not exist (never created or already removed); list terminals to find a live address`,
      );
    }
    return slot;
  }

  #require(id: TerminalId): Slot {
    const slot = this.#slots.get(id);
    if (!slot) throw new Error(`FakeHc: no terminal ${id}; create it with run() first`);
    return slot;
  }

  #snapshotOf(slot: Slot): HcTerminal {
    return structuredClone(slot.term) as HcTerminal;
  }

  /** Move a live terminal to finished, then kill its non-outliving children. */
  #finish(
    id: TerminalId,
    reason: HcFinishReason,
    exitCode: number | null,
    signalNumber: number | null,
  ): void {
    const slot = this.#require(id);
    if (slot.term.state === "finished") return;
    slot.term.state = "finished";
    slot.term.reason = reason;
    slot.term.exit_code = exitCode;
    slot.term.signal = signalNumber;
    slot.term.finished_ms = this.#now();
    slot.term.foreground = null;
    this.#publish(id, {
      type: "finished",
      terminal: id,
      seq: 0,
      data: { reason, exit_code: exitCode, signal: signalNumber },
    });
    for (const [childId, child] of this.#slots) {
      if (child.term.parent === id && !child.outliveParent && child.term.state === "live") {
        this.#finish(childId, "killed", null, 1);
      }
    }
  }

  #matches(filter: HcSubscribeFilter, term: HcTerminal): boolean {
    if (filter.terminal !== undefined && filter.terminal !== term.address) return false;
    return Object.entries(filter.labels ?? {}).every(([k, v]) => term.labels[k] === v);
  }

  #sendSnapshot(sub: Sub, reason: "initial" | "missed" | "reconnect"): void {
    if (sub.closed) return;
    const terminals = [...this.#slots.values()]
      .map((s) => this.#snapshotOf(s))
      .filter((t) => this.#matches(sub.filter, t));
    sub.onItem({ kind: "snapshot", reason, seq: this.#seq, terminals });
  }

  /** Publish an event about `id`; a `removed` event is matched against the pre-removal labels. */
  #publish(_id: TerminalId, event: HcEvent): void {
    this.#deliver({ ...event, seq: ++this.#seq } as HcEvent);
  }

  #deliver(event: HcEvent): void {
    if (!this.connected) return;
    const slot = this.#slots.get(event.terminal);
    if (!slot) return;
    const term = this.#snapshotOf(slot);
    for (const sub of this.#subs) {
      if (!sub.closed && this.#matches(sub.filter, term)) sub.onItem({ kind: "event", event });
    }
  }
}
