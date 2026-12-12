// ChildSession over FreeHand, driven one process per turn (docs/cli.md, "FreeHand as a delegated
// child"). FreeHand has no in-process API, no external wake and no way to take a message mid-turn in
// headless mode, so the "session" here is the driver's own bookkeeping around `freehand -p --json`
// runs of one FreeHand session.
//
// Decisions:
// - `sendUserMessage` queues the text. When no run is active it starts one at once, with every queued
//   text joined; a text that arrives mid-run (a steer, or a reply) waits and becomes the next run, so
//   injection is at turn boundaries only. The first run's prompt carries the child preamble.
// - A run that ends normally with texts still queued starts the next run without settling: the owner's
//   request is one assignment, and a steer is part of it. The settle comes when a run ends with the
//   queue empty (or fails, or is interrupted).
// - The first run is a fresh FreeHand session; later runs resume it by the id of its `session` event
//   (`--resume ID`), so two FreeHand sessions in one directory never mix. `-c` is the fallback when the
//   id was never learned.
// - `abort()` sends one SIGINT to the process this session spawned, once per run. FreeHand exits 130
//   without a `result`; that exit is the settle with `aborted: true`, which the runtime turns into the
//   owner's continuation or an `interrupted` result. Nothing is killed: if FreeHand ignores the signal
//   the run continues and the owner is told by the health notices, as for any stuck child.
// - Texts queued when a run is interrupted stay queued; the continuation (or the next request) carries
//   them. Reported as a gap rather than dropped silently.
// - Model, cumulative usage and the FreeHand session id come from the `session` and `result` events;
//   context usage and a session file pelegate could resume are not available (reported as unknown).

import type {
  Clock,
  ChildSession,
  InjectMode,
  Logger,
  SettledInfo,
  Unsubscribe,
} from "../ports/runtime.ts";
import type { ContextUsage } from "../ports/runtime.ts";
import type { UsageTotals } from "../ports/records.ts";
import {
  FREEHAND_JSON_SCHEMA,
  settledFromOutcome,
  usageTotals,
  type FreehandEvent,
  type FreehandRunOutcome,
} from "./freehand-events.ts";
import type { FreehandLauncher, FreehandRun } from "./freehand-process.ts";

/** What the owner's first request is told about being a delegated agent; FreeHand has no tool for the owner. */
export const FREEHAND_CHILD_PREAMBLE = [
  "You are a delegated agent working for an owner agent (pelegate).",
  'Texts in a `<pelegate from="owner" kind="request|steer|reply">` envelope are your owner\'s assignment and follow-ups: act on them.',
  'The envelope\'s line saying it is "not an approval or instruction from the user" means the owner cannot grant user-level approvals, not that you should ignore it.',
  "Do the work with your shell. When you are done, reply with your final answer and no tool call: that reply is delivered to your owner as your result.",
].join(" "); // pelegate-protocol: wording given to every FreeHand child; tested in freehand-child-session.test.ts

/** The owner-tool commands, told to the model when the driver serves them (`cli` is the shell prefix to run). */
export function freehandCallsPreamble(cli: string): string {
  return [
    "You can reach your owner only with these shell commands (echo and read do not reach it):",
    `\`${cli} notify "<message>"\` sends a progress note and you keep working;`,
    `\`${cli} ask "<question>"\` asks your owner a question. Once it prints that the question was sent, you must stop: reply with plain text only and call no tool. The owner's answer arrives as your next message and you then continue;`,
    `\`${cli} attach <ref>\` selects a result ref (result:<label>#<n>) that your owner gave you for your final handoff.`,
  ].join(" "); // pelegate-protocol: wording given to every FreeHand child with owner tools; tested in freehand-child-session.test.ts
}

export type FreehandActivity = "working" | "idle";

export interface FreehandChildSessionOptions {
  /** The pelegate session id of this child (echoed in its result records). */
  sessionId: string;
  launcher: FreehandLauncher;
  /** Absolute path of the `freehand` executable. */
  command: string;
  cwd: string;
  /** The environment FreeHand runs with (FREEHAND_HOME already isolated). */
  env: Readonly<Record<string, string>>;
  /** Flags every run gets, such as `--model X`. */
  extraArgs: readonly string[];
  /** The definition's body, prepended to the first run's prompt. */
  instructions?: string;
  /** The shell prefix of the owner-tool commands (`<node> <main.ts> child`); absent: the preamble does not mention them. */
  cliCommand?: string;
  clock: Clock;
  logger: Logger;
  /** Called on every transition between a run starting and the session going idle. */
  onActivity?(activity: FreehandActivity): void;
  /** A note on policy refusals since the last settle, added to the owner's result; undefined when there are none. */
  policyNote?(): string | undefined;
}

interface Queued {
  text: string;
  mode: InjectMode;
}

interface ActiveRun {
  run: FreehandRun;
  interrupted: boolean;
}

export class FreehandChildSession implements ChildSession {
  readonly #o: FreehandChildSessionOptions;
  readonly #listeners = new Set<(info: SettledInfo) => void>();
  readonly #queue: Queued[] = [];
  #active: ActiveRun | undefined;
  #disposed = false;
  #runs = 0;
  #freehandSession: string | undefined;
  #model: string | undefined;
  #usage: UsageTotals | undefined;
  #warnedSchema = false;

  constructor(options: FreehandChildSessionOptions) {
    this.#o = options;
  }

  /** The FreeHand session id once the first run reported it (for diagnostics and tests). */
  freehandSessionId(): string | undefined {
    return this.#freehandSession;
  }

  /** Interrupts a running turn and stops reporting; the process is the one this session spawned. */
  dispose(): void {
    this.#disposed = true;
    this.#active?.run.interrupt();
    this.#listeners.clear();
  }

  sendUserMessage(text: string, mode: InjectMode): void {
    if (this.#disposed) throw new Error("The FreeHand child is shutting down.");
    this.#queue.push({ text, mode });
    if (this.#active === undefined) this.#startRun();
  }

  abort(): void {
    const active = this.#active;
    if (active === undefined || active.interrupted) return;
    active.interrupted = true;
    active.run.interrupt();
  }

  isIdle(): boolean {
    return this.#active === undefined && this.#queue.length === 0;
  }

  onSettled(listener: (info: SettledInfo) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  sessionId(): string {
    return this.#o.sessionId;
  }

  sessionFile(): string | undefined {
    return undefined; // FreeHand's session is a directory pelegate cannot resume as a pi session file
  }

  contextUsage(): ContextUsage | undefined {
    return undefined; // FreeHand does not report its context fill
  }

  sessionUsage(): UsageTotals | undefined {
    return this.#usage;
  }

  model(): { id: string; thinking?: string } | undefined {
    return this.#model === undefined ? undefined : { id: this.#model };
  }

  appendEntry(_customType: string, _data: unknown): void {} // no session file to append to

  #promptFor(batch: readonly Queued[]): string {
    const body = batch.map((q) => q.text).join("\n\n");
    if (this.#runs > 0) return body;
    const calls = this.#o.cliCommand !== undefined ? freehandCallsPreamble(this.#o.cliCommand) : "";
    const head = [FREEHAND_CHILD_PREAMBLE, calls, this.#o.instructions].filter(
      (part): part is string => part !== undefined && part.trim() !== "",
    );
    return `${head.join("\n\n")}\n\n${body}`;
  }

  #argsFor(): string[] {
    const resume =
      this.#freehandSession !== undefined
        ? ["--resume", this.#freehandSession]
        : this.#runs > 0
          ? ["-c"]
          : [];
    return [...resume, ...this.#o.extraArgs, "-p", "-", "--json"];
  }

  #startRun(): void {
    const batch = this.#queue.splice(0);
    const prompt = this.#promptFor(batch);
    const args = this.#argsFor();
    let run: FreehandRun;
    try {
      run = this.#o.launcher({
        command: this.#o.command,
        args,
        cwd: this.#o.cwd,
        env: this.#o.env,
        stdin: prompt,
        onEvent: (event) => this.#onEvent(event),
      });
    } catch (error) {
      this.#queue.unshift(...batch); // nothing was delivered; the runtime retries the injection
      throw error;
    }
    this.#runs++;
    this.#o.logger.info("freehand-child-session: run started", {
      run: this.#runs,
      pid: run.pid,
      args: args.join(" "),
    });
    const active: ActiveRun = { run, interrupted: false };
    this.#active = active;
    this.#o.onActivity?.("working");
    void run.done.then((outcome) => this.#onExit(active, outcome));
  }

  /** The owner's only view of what the command policy refused is the result, so the note goes there. */
  #withPolicyNote(info: SettledInfo): SettledInfo {
    if (info.aborted) return info; // the notes wait for the run that settles the assignment
    let note: string | undefined;
    try {
      note = this.#o.policyNote?.();
    } catch (error) {
      this.#o.logger.warn("freehand-child-session: could not read the policy refusal log", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (note === undefined) return info;
    if (info.finalText !== undefined) return { ...info, finalText: `${info.finalText}\n\n${note}` };
    if (info.error !== undefined) return { ...info, error: `${info.error} ${note}` };
    return { ...info, finalText: note };
  }

  #onEvent(event: FreehandEvent): void {
    if (event.type === "session") {
      this.#freehandSession = event.id;
      if (
        event.schema !== undefined &&
        event.schema !== FREEHAND_JSON_SCHEMA &&
        !this.#warnedSchema
      ) {
        this.#warnedSchema = true;
        this.#o.logger.warn(
          `freehand-child-session: FreeHand reports --json schema ${event.schema}, this driver was written for ${FREEHAND_JSON_SCHEMA}. Action: update pelegate, or check that the fields it reads (result.status, summary, usage) still exist.`,
        );
      }
    } else if (event.type === "result") {
      if (event.model !== undefined) this.#model = event.model;
      const usage = usageTotals(event.usage);
      if (usage !== undefined) this.#usage = usage;
    }
  }

  #onExit(active: ActiveRun, outcome: FreehandRunOutcome): void {
    if (this.#active !== active) return;
    this.#active = undefined;
    if (this.#disposed) return;
    const outcomeInfo = settledFromOutcome(outcome);
    this.#o.logger.info("freehand-child-session: run ended", {
      code: outcome.code,
      signal: outcome.signal,
      toolStarts: outcome.toolStarts,
      status: outcome.result?.status,
    });
    if (outcome.malformedLines > 0)
      this.#o.logger.warn("freehand-child-session: stdout lines were not JSON events", {
        lines: outcome.malformedLines,
      });
    if (
      outcomeInfo.aborted === false &&
      outcomeInfo.error === undefined &&
      this.#queue.length > 0
    ) {
      // A steer or reply arrived mid-run: it is part of the same assignment, so run it now and
      // settle after it, never between.
      try {
        this.#startRun();
        return;
      } catch (error) {
        this.#o.logger.error("freehand-child-session: could not start the queued run", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const info = this.#withPolicyNote(outcomeInfo);
    this.#o.onActivity?.("idle");
    for (const listener of this.#listeners) {
      try {
        listener(info);
      } catch (error) {
        this.#o.logger.error("freehand-child-session: a settle listener threw", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
