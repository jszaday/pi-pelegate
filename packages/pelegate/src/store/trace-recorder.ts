// The recorder of one process (docs/design-trace.md, sections 3 and 4): it implements TraceSink and
// writes that process's trace files.
//
// - The calls of an operation only copy values. Lines are encoded when they are written.
// - One flush at a time. It appends the batch, then checks that the path still leads to the open file
//   (else a new file, and the batch again), then rotates a full file. Appending comes first so that a
//   batch that waited while a window was kept still reaches the linked file.
// - Only the writes of batches are asynchronous. Opening a file with its head, and the checks, are
//   short synchronous calls, so no file is ever seen without a head.
// - A failed or short write drops what did not arrive, counts it, and nothing is tried for
//   `trace.retryMs`. The same after a file could not be started; a full file is not appended to.
// - At exit the same steps run synchronously, batch by batch, including a batch whose write has not
//   been confirmed.
// - Nothing is thrown, one warning with a code and no path is logged, and without a logger none is.

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
  write,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  encodeClock,
  encodeHead,
  encodeOpen,
  encodeSpan,
  traceFileName,
} from "../kinds/trace-format.ts";
import type { Clock, Logger, TimerHandle } from "../ports/runtime.ts";
import type {
  TraceFacts,
  TraceHeadRecord,
  TraceOp,
  TraceOutcome,
  TraceSink,
  TraceSpan,
  TraceSpanRecord,
} from "../ports/trace.ts";
import type { Settings } from "../settings/schema.ts";
import { PRIVATE_FILE_MODE } from "./fs-atomic.ts";
import { ensureTraceDirectories, traceDirectories } from "./trace-files.ts";
import { sweepTrace } from "./trace-sweep.ts";

const US_PER_MS = 1000; // pelegate-protocol: microseconds in a millisecond
const NS_PER_US = 1000n; // pelegate-protocol: nanoseconds in a microsecond

/** The calls that the recorder makes on its files, so a test can fail, shorten or hold one. */
export interface TraceRecorderFs {
  /** Creates a file that must not exist yet, for appending, readable by its owner only. */
  openNew(path: string): number;
  /** One write call; resolves to the bytes written, which may be fewer than given. */
  write(fd: number, data: Uint8Array): Promise<number>;
  writeSync(fd: number, data: Uint8Array): number;
  /** Whether `path` still names the file behind `fd`. */
  holds(fd: number, path: string): boolean;
  close(fd: number): void;
  unlink(path: string): void;
}

export const nodeTraceRecorderFs: TraceRecorderFs = {
  openNew: (path) => {
    const fd = openSync(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL,
      PRIVATE_FILE_MODE,
    );
    try {
      fchmodSync(fd, PRIVATE_FILE_MODE); // the umask may have taken bits away
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return fd;
  },
  write: (fd, data) =>
    new Promise((resolve, reject) => {
      write(fd, data, (error, written) => (error ? reject(error) : resolve(written)));
    }),
  writeSync: (fd, data) => writeSync(fd, data),
  holds: (fd, path) => {
    try {
      const named = lstatSync(path);
      const open = fstatSync(fd);
      return named.dev === open.dev && named.ino === open.ino;
    } catch {
      return false;
    }
  },
  close: (fd) => closeSync(fd),
  unlink: (path) => unlinkSync(path),
};

export interface TraceRecorderOptions {
  dataRoot: string;
  /** What the head of each file says about this process. An owner or child also sweeps. */
  process: Omit<TraceHeadRecord, "open" | "lost">;
  settings: () => Settings;
  /** Its timers must not keep the process alive. */
  clock: Clock;
  /** Where the one warning goes. Leave it out where the error output can reach a model. */
  logger?: Logger;
  fs?: TraceRecorderFs;
  /** The system's monotonic clock in whole microseconds. */
  monotonicUs?: () => number;
  /** Runs `close` when the process exits; returns what takes that back. */
  onExit?: (close: () => void) => () => void;
}

interface Operation extends TraceSpanRecord {
  /** Waits in the buffer. */
  queued: boolean;
  /** Number of the last file that has an open line or head entry of it. */
  openFile?: number;
  /** That line already says that the request was sent. */
  openSent: boolean;
}

interface OpenFile {
  fd: number;
  path: string;
  number: number;
  size: number;
  /** A write failed: the next one starts with a line break, so only the torn line is lost. */
  torn: boolean;
  /** It is full, or its name is gone, and no next file could be started: do not append. */
  done: boolean;
}

/** One write that a batch asks for; the driver sends back the bytes written. */
interface Write {
  fd: number;
  data: Uint8Array;
}

const NO_SPAN: TraceSpan = { add() {}, sent() {}, answered() {}, end() {} };

const codeOf = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code) ? code : "other";
};

function onProcessExit(close: () => void): () => void {
  process.on("exit", close);
  return () => void process.off("exit", close);
}

export class TraceRecorder implements TraceSink {
  readonly #options: TraceRecorderOptions;
  readonly #fs: TraceRecorderFs;
  readonly #mono: () => number;
  readonly #forgetExit: () => void;
  readonly #open = new Set<Operation>();
  #buffer: Operation[] = [];
  /** The ended operations of the write that has not been confirmed. */
  #inFlight: Operation[] = [];
  #file: OpenFile | undefined;
  /** The files of this process that it has not deleted, oldest first. */
  #paths: string[] = [];
  #number = 0;
  #nextId = 1;
  #lost = 0;
  /** The number of lost spans that the files already state. */
  #reported = 0;
  #retryAtUs = 0;
  #lastSweepUs: number | undefined;
  /** An operation ended in an error: write on the next turn. */
  #urgent = false;
  #timer: { handle: TimerHandle; dueUs: number } | undefined;
  #running: Promise<void> | undefined;
  /** Bytes of the asynchronous write that is on its way: the file's size does not have them yet. */
  #pendingBytes = 0;
  /** Set by `close`: the open operations that have still to get their line. */
  #exitOpen: Set<Operation> | undefined;
  #closed = false;
  #warned = false;

  /** Starts the first file, with its head, before it returns. */
  constructor(options: TraceRecorderOptions) {
    this.#options = options;
    this.#fs = options.fs ?? nodeTraceRecorderFs;
    this.#mono = options.monotonicUs ?? (() => Number(process.hrtime.bigint() / NS_PER_US));
    this.#forgetExit = (options.onExit ?? onProcessExit)(() => this.close());
    if (!this.#startFile()) this.#backOff();
  }

  /** Spans lost so far. */
  get lost(): number {
    return this.#lost;
  }

  start(op: TraceOp, facts?: TraceFacts): TraceSpan {
    if (this.#closed) return NO_SPAN;
    const operation: Operation = {
      id: this.#nextId++,
      op,
      startUs: this.#mono(),
      run: facts?.run,
      request: facts?.request,
      record: facts?.record,
      terminal: facts?.terminal,
      queued: false,
      openSent: false,
    };
    this.#open.add(operation);
    if (!this.#timer) this.#schedule(this.#settings.flushMs);
    const since = () => this.#mono() - operation.startUs;
    return {
      add: (more) => {
        operation.run = more.run ?? operation.run;
        operation.request = more.request ?? operation.request;
        operation.record = more.record ?? operation.record;
        operation.terminal = more.terminal ?? operation.terminal;
      },
      sent: (connection) => {
        operation.connection = connection;
        operation.sentUs = since();
      },
      answered: () => {
        if (operation.lateUs !== undefined) return;
        operation.lateUs = since();
        // Its line may be written already: write it again.
        if (operation.outcome !== undefined && !operation.queued) this.#queue(operation);
      },
      end: (outcome: TraceOutcome, code?: string) => {
        if (operation.outcome !== undefined) return;
        operation.outcome = outcome;
        operation.code = code;
        operation.durationUs = since();
        this.#open.delete(operation);
        if (outcome === "error") this.#urgent = true;
        this.#queue(operation);
      },
    };
  }

  /** Writes what waits now, unless a write is already on its way or the recorder is waiting. */
  flush(): Promise<void> {
    return this.#running ?? this.#run(0);
  }

  /** Writes everything that is in memory, synchronously, and records nothing more. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#timer?.handle.cancel();
    this.#forgetExit();
    const unconfirmed = this.#running !== undefined;
    this.#buffer.unshift(...this.#inFlight);
    this.#inFlight = [];
    if (this.#file) {
      // An unfinished write may arrive, whole or as a torn line.
      this.#file.size += this.#pendingBytes;
      this.#file.torn = true;
    }
    // One line at most for each: a rotation must not ask for all of them again, or exit never ends.
    this.#exitOpen = new Set(this.#unwrittenOpen());
    let more = this.#waiting() || this.#unanswered();
    while (more) {
      if (!this.#writeSync(this.#batch(0))) {
        this.#giveUp();
        break;
      }
      more = this.#waiting();
    }
    // With a write on its way the descriptor stays open, so that its number is not used again.
    if (this.#file && !unconfirmed) this.#closeQuietly(this.#file.fd);
  }

  /** A write failed at exit: counts what is left and tries once more to state the loss. */
  #giveUp(): void {
    this.#lost += this.#buffer.length;
    this.#buffer = [];
    // This write takes as many of the open operations as fit: after a crash they say the most.
    this.#writeSync(this.#batch(0));
  }

  get #settings(): Settings["trace"] {
    return this.#options.settings().trace;
  }

  #queue(operation: Operation): void {
    if (this.#closed) return;
    const { bufferMax, batchMax, flushMs } = this.#settings;
    if (this.#buffer.length + this.#inFlight.length >= bufferMax) {
      this.#lost += 1;
      this.#warn("BUFFER_FULL");
    } else {
      operation.queued = true;
      this.#buffer.push(operation);
    }
    if (this.#urgent || this.#buffer.length >= batchMax) this.#schedule(0);
    else if (!this.#timer) this.#schedule(flushMs);
  }

  /** Open operations that the current file does not yet describe as they are. */
  #unwrittenOpen(): Operation[] {
    if (this.#exitOpen) return [...this.#exitOpen];
    const number = this.#file?.number;
    return [...this.#open].filter(
      (o) => o.openFile !== number || (o.sentUs !== undefined && !o.openSent),
    );
  }

  #markOpen(operation: Operation, file: number, sent: boolean): void {
    operation.openFile = file;
    operation.openSent = sent;
    this.#exitOpen?.delete(operation);
  }

  /**
   * A request to hc is on its way. Each flush then writes a clock line, so that a window taken during
   * a hang shows how long it has lasted. It ends with its timeout, so this fills no file.
   */
  #unanswered(): boolean {
    return [...this.#open].some((o) => o.sentUs !== undefined && o.lateUs === undefined);
  }

  #waiting(): boolean {
    return (
      this.#buffer.length > 0 || this.#lost > this.#reported || this.#unwrittenOpen().length > 0
    );
  }

  #schedule(delayMs: number): void {
    if (this.#closed) return;
    const nowUs = this.#mono();
    const delay = Math.max(delayMs, Math.ceil((this.#retryAtUs - nowUs) / US_PER_MS));
    const dueUs = nowUs + delay * US_PER_MS;
    if (this.#timer && this.#timer.dueUs <= dueUs) return;
    this.#timer?.handle.cancel();
    const handle = this.#options.clock.setTimeout(() => {
      this.#timer = undefined;
      const lateUs = this.#mono() - dueUs;
      // Late means that a whole tick was missed: the event loop stood still.
      void this.#run(lateUs >= this.#settings.flushMs * US_PER_MS ? lateUs : 0);
    }, delay);
    this.#timer = { handle, dueUs };
  }

  #rearm(): void {
    const { batchMax, flushMs } = this.#settings;
    if (this.#urgent || this.#buffer.length >= batchMax) this.#schedule(0);
    else if (this.#buffer.length > 0 || this.#open.size > 0 || this.#lost > this.#reported)
      this.#schedule(flushMs);
  }

  #run(tickLateUs: number): Promise<void> {
    // A run that is on its way arms the timer again when it ends.
    if (this.#closed || this.#running) return Promise.resolve();
    const waiting = tickLateUs > 0 || this.#waiting() || this.#unanswered();
    if (!waiting) this.#urgent = false;
    if (!waiting || this.#mono() < this.#retryAtUs) {
      this.#rearm();
      return Promise.resolve();
    }
    const running = this.#writeAsync(this.#batch(tickLateUs)).then(() => {
      this.#running = undefined;
      this.#rearm();
    });
    this.#running = running;
    return running;
  }

  async #writeAsync(batch: Generator<Write, boolean, number>): Promise<void> {
    try {
      let step = batch.next();
      while (!step.done) {
        let written: number;
        try {
          this.#pendingBytes = step.value.data.length;
          written = await this.#fs.write(step.value.fd, step.value.data);
          this.#pendingBytes = 0;
        } catch (error) {
          this.#pendingBytes = 0;
          if (this.#closed) return; // `close` has written the batch itself
          step = batch.throw(error);
          continue;
        }
        if (this.#closed) return;
        step = batch.next(written);
      }
    } catch (error) {
      this.#warn(codeOf(error));
      this.#backOff();
    }
  }

  #writeSync(batch: Generator<Write, boolean, number>): boolean {
    try {
      let step = batch.next();
      while (!step.done) {
        let written: number;
        try {
          written = this.#fs.writeSync(step.value.fd, step.value.data);
        } catch (error) {
          step = batch.throw(error);
          continue;
        }
        step = batch.next(written);
      }
      return step.value;
    } catch (error) {
      this.#warn(codeOf(error));
      return false;
    }
  }

  /** One flush. Returns false when something failed and the recorder has to wait. */
  *#batch(tickLateUs: number): Generator<Write, boolean, number> {
    const { batchMax, fileMaxBytes } = this.#settings;
    const last = this.#file;
    // Writes that keep failing must not grow a file past its size either.
    const spent = !last || last.done || (last.torn && last.size >= fileMaxBytes);
    if (spent && !this.#startFile()) {
      this.#backOff();
      return false;
    }
    const file = this.#file!;
    this.#urgent = false;
    const ended = this.#buffer.splice(0, batchMax);
    this.#inFlight = ended;
    const lines: string[] = [];
    for (const operation of ended) {
      operation.queued = false;
      const line = encodeSpan(operation);
      if (line === undefined) this.#lost += 1;
      else lines.push(line);
    }
    const spans = lines.length;
    const open = this.#unwrittenOpen().slice(0, batchMax - ended.length);
    const sent = open.map((operation) => operation.sentUs !== undefined);
    for (const operation of open) lines.push(encodeOpen(operation) ?? "");
    const lost = this.#lost;
    lines.push(
      encodeClock({
        monotonicUs: this.#mono(),
        wallMs: this.#options.clock.now(),
        tickLateUs,
        lost,
      }) ?? "",
    );
    const text = lines.join("");
    const written = (to: OpenFile) => {
      open.forEach((operation, index) => this.#markOpen(operation, to.number, sent[index]!));
      this.#reported = lost;
      this.#retryAtUs = 0;
    };
    let ok = yield* this.#append(file, text, spans);
    if (ok) {
      written(file);
      if (!this.#fs.holds(file.fd, file.path)) {
        // The name is gone: the same batch goes into a new file as well.
        this.#paths = this.#paths.filter((path) => path !== file.path);
        if (this.#startFile()) {
          const next = this.#file!;
          ok = yield* this.#append(next, text, spans);
          if (ok) written(next);
        } else {
          file.done = true;
          this.#lost += spans;
          ok = false;
          this.#backOff();
        }
      }
    }
    this.#inFlight = [];
    const current = this.#file!;
    if (ok && current.size >= fileMaxBytes && !this.#startFile()) {
      current.done = true;
      this.#backOff();
      return false;
    }
    return ok;
  }

  /** Appends `text`, whose first `spans` lines are ended operations. */
  *#append(file: OpenFile, text: string, spans: number): Generator<Write, boolean, number> {
    const prefix = file.torn ? "\n" : "";
    const data = Buffer.from(prefix + text);
    let written = 0;
    let code = "SHORT_WRITE";
    try {
      written = yield { fd: file.fd, data };
    } catch (error) {
      code = codeOf(error);
    }
    file.size += written;
    file.torn = written < data.length;
    if (!file.torn) return true;
    // Nobody can read what arrived in a file whose name is gone. A link to it is not looked for: a
    // count that is too high is better than one that is too low.
    const arrived = this.#fs.holds(file.fd, file.path)
      ? data.toString("utf8", 0, written).split("\n").length - 1 - prefix.length
      : 0;
    this.#lost += spans - Math.min(spans, Math.max(0, arrived));
    this.#warn(code);
    this.#backOff();
    return false;
  }

  /** Starts the next file with its head. The oldest file beyond the limit is deleted. */
  #startFile(): boolean {
    try {
      const { dataRoot, process: identity } = this.#options;
      const { batchMax, filesPerProcess } = this.#settings;
      ensureTraceDirectories(dataRoot);
      const number = ++this.#number;
      const name = traceFileName({ ...identity, number });
      // Bounded like a batch, so that the head stays readable.
      const open = [...this.#open].slice(0, batchMax);
      const lost = this.#lost;
      const head = encodeHead({ ...identity, open, lost });
      if (name === undefined || head === undefined) {
        this.#warn("INVALID_PROCESS");
        return false;
      }
      const path = join(traceDirectories(dataRoot).live, name);
      const data = Buffer.from(head);
      const fd = this.#fs.openNew(path);
      try {
        if (this.#fs.writeSync(fd, data) < data.length)
          throw Object.assign(new Error("short write"), { code: "ENOSPC" });
      } catch (error) {
        this.#closeQuietly(fd);
        this.#unlinkQuietly(path);
        throw error;
      }
      const previous = this.#file;
      // `close` may run while a write to the previous file is on its way.
      if (previous && !(this.#closed && this.#running)) this.#closeQuietly(previous.fd);
      this.#file = { fd, path, number, size: data.length, torn: false, done: false };
      for (const operation of open)
        this.#markOpen(operation, number, operation.sentUs !== undefined);
      this.#reported = lost;
      this.#paths.push(path);
      while (this.#paths.length > filesPerProcess) this.#unlinkQuietly(this.#paths.shift()!);
      this.#startSweep();
      return true;
    } catch (error) {
      this.#warn(codeOf(error));
      return false;
    }
  }

  /** A long-lived recorder sweeps when it starts a file and its last sweep is old. */
  #startSweep(): void {
    const { role } = this.#options.process;
    if (this.#closed || (role !== "owner" && role !== "child")) return;
    const nowUs = this.#mono();
    const last = this.#lastSweepUs;
    if (last !== undefined && nowUs - last <= this.#settings.sweepMs * US_PER_MS) return;
    this.#lastSweepUs = nowUs;
    const { dataRoot, settings, clock } = this.#options;
    clock.setTimeout(() => {
      try {
        sweepTrace({ dataRoot, settings, now: () => clock.now() });
      } catch (error) {
        this.#warn(codeOf(error));
      }
    }, 0);
  }

  #backOff(): void {
    this.#retryAtUs = this.#mono() + this.#settings.retryMs * US_PER_MS;
  }

  #closeQuietly(fd: number): void {
    try {
      this.#fs.close(fd);
    } catch {
      // Nothing is lost that a warning could save.
    }
  }

  #unlinkQuietly(path: string): void {
    try {
      this.#fs.unlink(path);
    } catch {
      // Gone already, or the sweep takes it later.
    }
  }

  #warn(code: string): void {
    if (this.#warned) return;
    this.#warned = true;
    try {
      this.#options.logger?.warn(
        `Trace records were lost (${code}). Check free space and permissions under the data root's trace directory, or set trace.enabled to false; operations are not affected`,
        { code },
      );
    } catch {
      // A logger that throws must not reach the operation.
    }
  }
}
