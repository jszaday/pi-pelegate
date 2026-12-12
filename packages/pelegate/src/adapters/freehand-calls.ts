// The call queue between a FreeHand child's shell and its driver (docs/cli.md, "FreeHand as a
// delegated child" -> "Owner tools from the shell"). FreeHand has one `bash` tool, so the model
// reaches `notify_owner`, `await_owner` and `attach_handoff` by running `pelegate child ...`. That
// short-lived process cannot host the child runtime (one process claims one assignment), so it
// hands the call to the driver through two file queues in the child's own mailbox and waits for the
// answer:
//
// - `freehand-calls/requests/`: written by the CLI, read and removed by the driver.
// - `freehand-calls/answers/`: written by the driver, read and removed by the CLI.
//
// Decisions:
// - The driver is the only executor. It runs the real child tool in-process, so a call has exactly
//   the records, validation and errors of a pi or Claude child; nothing here writes a mailbox record.
// - The driver removes a request before it runs it (at most once): a duplicated notice or question
//   is worse than a call the model is told failed.
// - A request carries the child's run id and an expiry. The driver refuses another run's id (a stale
//   FreeHand, an edited environment) and drops a request whose caller already gave up, so a timed-out
//   CLI never leaves a late notice behind.
// - Access control is the 0700 queue directory (checked by the CLI before it writes) inside the
//   0700 mailbox; the environment names carrying its path and the run id are the only pelegate
//   variables FreeHand's commands get back.

import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Clock, Logger, TimerHandle } from "../ports/runtime.ts";
import { FileQueue } from "./claude-queue.ts";

/** The tools a shell command may reach; everything else in a request is refused. */
export const CALL_TOOLS = ["notify_owner", "await_owner", "attach_handoff"] as const;
export type CallTool = (typeof CALL_TOOLS)[number];

/** Environment names handed back to FreeHand's commands (see `freehandEnv`). */
export const CALLS_DIR_ENV = "PELEGATE_CALLS_DIR";
export const CALLS_RUN_ENV = "PELEGATE_CALLS_RUN";

const CALLS_DIR = "freehand-calls";
const PRIVATE_DIR_MODE = 0o700; // pelegate-protocol: owner-only directory mode
const GROUP_OTHER_BITS = 0o077; // pelegate-protocol: permission bits no one but the owner may hold
const MODE_BITS = 0o777; // pelegate-protocol: permission bits of a file mode
const OCTAL = 8; // pelegate-protocol: radix of a printed file mode
const MS_PER_SECOND = 1000; // pelegate-protocol: unit conversion
/** How often the driver and a waiting CLI read their queue. */
const POLL_MS = 100; // pelegate-protocol: shell-call latency bound, not a setting
/** How long the CLI waits for the driver; the driver answers in milliseconds, so silence means it is gone. */
export const ANSWER_WAIT_MS = 30000; // pelegate-protocol: bound on a silent driver, not a setting

export interface CallRequest {
  id: string;
  runId: string;
  tool: string;
  args: Record<string, unknown>;
  /** `Clock.now()` after which the caller no longer waits. */
  expiresAt: number;
}

export interface CallAnswer {
  id: string;
  text: string;
  isError: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseCallRequest(raw: unknown): CallRequest | undefined {
  if (!isObject(raw)) return undefined;
  const { id, runId, tool, args, expiresAt } = raw;
  if (typeof id !== "string" || typeof runId !== "string" || typeof tool !== "string")
    return undefined;
  if (!isObject(args) || typeof expiresAt !== "number") return undefined;
  return { id, runId, tool, args, expiresAt };
}

export function parseCallAnswer(raw: unknown): CallAnswer | undefined {
  if (!isObject(raw)) return undefined;
  const { id, text, isError } = raw;
  if (typeof id !== "string" || typeof text !== "string" || typeof isError !== "boolean")
    return undefined;
  return { id, text, isError };
}

export interface CallQueues {
  /** The directory whose path goes into `PELEGATE_CALLS_DIR`. */
  dir: string;
  requests: FileQueue<CallRequest>;
  answers: FileQueue<CallAnswer>;
}

function queuesIn(dir: string, warn?: (message: string) => void): CallQueues {
  const anchor = dirname(dir);
  return {
    dir,
    requests: new FileQueue({
      directory: join(dir, "requests"),
      parse: parseCallRequest,
      anchor,
      ...(warn ? { warn } : {}),
    }),
    answers: new FileQueue({
      directory: join(dir, "answers"),
      parse: parseCallAnswer,
      anchor,
      ...(warn ? { warn } : {}),
    }),
  };
}

/** Driver side: creates `<mailbox>/freehand-calls/{requests,answers}` (0700) and opens them. */
export function prepareFreehandCalls(
  mailbox: string,
  warn?: (message: string) => void,
): CallQueues {
  const dir = join(mailbox, CALLS_DIR);
  for (const sub of ["requests", "answers"])
    mkdirSync(join(dir, sub), { recursive: true, mode: PRIVATE_DIR_MODE });
  return queuesIn(dir, warn);
}

/**
 * CLI side: opens the queues in `dir` (from `PELEGATE_CALLS_DIR`) after checking that the directory
 * and both queues are real directories, not links, owned by this user and closed to everyone else.
 * Throws a message with cause and action otherwise.
 */
export function openFreehandCalls(
  dir: string,
  uid: number | undefined,
  warn?: (message: string) => void,
): CallQueues {
  for (const path of [dir, join(dir, "requests"), join(dir, "answers")]) {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(path);
    } catch {
      throw new Error(
        `The call queue ${path} does not exist, so the owner tools are not reachable from here. Action: this command only works inside a delegated FreeHand child; if you are in one, the owner may have stopped this agent, so end your turn.`,
      );
    }
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error(
        `The call queue ${path} is not a plain directory, so it is not trusted. Action: do not edit ${CALLS_DIR_ENV}; ask the owner to stop this agent and start it again.`,
      );
    if ((info.mode & GROUP_OTHER_BITS) !== 0 || (uid !== undefined && info.uid !== uid))
      throw new Error(
        `The call queue ${path} is not private to this user (mode ${(info.mode & MODE_BITS).toString(OCTAL)}), so it is not trusted. Action: ask the owner to stop this agent and start it again.`,
      );
  }
  return queuesIn(dir, warn);
}

export interface CallDriverOptions {
  queues: CallQueues;
  /** `PELEGATE_CALLS_RUN`. */
  runId: string;
  tool: CallTool;
  args: Record<string, unknown>;
  clock: Clock;
  /** Default `ANSWER_WAIT_MS`; tests shorten it. */
  waitMs?: number;
  newId?: () => string;
}

/** CLI side: queues one call and waits for the driver's answer; throws, with cause and action, when none comes. */
export async function callDriver(o: CallDriverOptions): Promise<CallAnswer> {
  const wait = o.waitMs ?? ANSWER_WAIT_MS;
  const id = (o.newId ?? randomUUID)();
  const started = o.clock.now();
  const name = o.queues.requests.append({
    id,
    runId: o.runId,
    tool: o.tool,
    args: o.args,
    expiresAt: started + wait,
  });
  for (;;) {
    const answer = o.queues.answers.list().find((e) => e.value.id === id);
    if (answer) {
      o.queues.answers.remove(answer.name);
      return answer.value;
    }
    if (o.clock.now() - started >= wait) break;
    await o.clock.sleep(POLL_MS);
  }
  // Withdraw the request, and learn whether the driver had already taken it: a request still in the
  // queue never ran; one that is gone may be running or have run, so the outcome is unknown.
  const stillQueued = o.queues.requests.list().some((e) => e.name === name);
  o.queues.requests.remove(name);
  const late = o.queues.answers.list().find((e) => e.value.id === id);
  if (late) {
    o.queues.answers.remove(late.name);
    return late.value;
  }
  const seconds = Math.max(1, Math.round(wait / MS_PER_SECOND));
  throw new Error(
    stillQueued
      ? `The agent's driver did not answer ${o.tool} within ${seconds} s, so the call was withdrawn before it ran and nothing was sent to the owner. Action: the driver may be shutting down or stuck; end your turn with a short final answer saying the call failed, and the owner will see it.`
      : `The agent's driver took ${o.tool} but did not answer within ${seconds} s, so whether it ran is unknown: a notice or question may or may not have reached the owner. Action: do not repeat the call; end your turn with a short final answer saying the outcome of ${o.tool} is unknown, and the owner will see it.`,
  );
}

/** What the driver executes a request with: an MCP-style tool. */
export interface CallHandler {
  name: string;
  call(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

export interface CallServerOptions {
  queues: CallQueues;
  /** The child's own run id; a request with another is refused. */
  runId: string;
  handlers: readonly CallHandler[];
  clock: Clock;
  logger: Logger;
}

const refusal = (id: string, text: string): CallAnswer => ({ id, text, isError: true });

/** Driver side: serves the request queue until `close`. */
export class CallServer {
  readonly #o: CallServerOptions;
  #timer: TimerHandle | undefined;
  #busy = false;

  constructor(options: CallServerOptions) {
    this.#o = options;
  }

  /** Empties stale requests and answers of an earlier driver and starts reading. Idempotent. */
  open(): void {
    if (this.#timer) return;
    this.#o.queues.requests.clear();
    this.#o.queues.answers.clear(); // answers to callers that are gone would never be read
    this.#timer = this.#o.clock.setInterval(() => void this.poll(), POLL_MS);
  }

  close(): void {
    this.#timer?.cancel();
    this.#timer = undefined;
  }

  /** Serves every queued request now, in write order. A failure is logged and answered, never thrown. */
  async poll(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      for (const { name, value } of this.#o.queues.requests.list()) {
        this.#o.queues.requests.remove(name);
        await this.#serve(value);
      }
    } catch (error) {
      this.#o.logger.error(
        `freehand-calls: could not serve the call queue: ${error instanceof Error ? error.message : String(error)}. Action: none needed unless the child's shell calls time out; then ask the owner to stop and restart this agent.`,
      );
    } finally {
      this.#busy = false;
    }
  }

  async #serve(request: CallRequest): Promise<void> {
    const { queues, runId, handlers, clock, logger } = this.#o;
    if (clock.now() >= request.expiresAt) {
      logger.warn(
        `freehand-calls: dropped ${request.tool} ${request.id}: its caller had stopped waiting. Action: none; the call had no effect.`,
      );
      return;
    }
    let answer: CallAnswer;
    const handler = handlers.find((h) => h.name === request.tool);
    if (request.runId !== runId)
      answer = refusal(
        request.id,
        `This call carries run id ${request.runId}, not this agent's, so it was refused and nothing was sent. Action: the command came from another or an earlier agent; do not edit ${CALLS_RUN_ENV}, and end your turn if this agent is no longer running.`,
      );
    else if (handler === undefined)
      answer = refusal(
        request.id,
        `${request.tool} is not a tool a shell command can reach. Action: use one of ${CALL_TOOLS.join(", ")}.`,
      );
    else {
      try {
        const result = await handler.call(request.args);
        answer = { id: request.id, text: result.text, isError: result.isError };
      } catch (error) {
        answer = refusal(
          request.id,
          `${request.tool} failed unexpectedly: ${error instanceof Error ? error.message : String(error)}. Action: retry once; if it fails again, end your turn and say so in your final answer.`,
        );
      }
    }
    if (clock.now() >= request.expiresAt) {
      // The call ran, but its caller gave up while it did; nobody would remove this answer.
      logger.warn(
        `freehand-calls: ${request.tool} ${request.id} finished after its caller stopped waiting, so its answer was dropped. Action: none; the call took effect and the caller was told its outcome is unknown.`,
      );
      return;
    }
    queues.answers.append(answer);
  }
}
