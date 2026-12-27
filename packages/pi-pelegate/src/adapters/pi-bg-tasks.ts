// BackgroundTasks over pi-bg's event contract v1 (docs/design.md, "Background tasks at hand-back"): the consumer emits
// `pi-bg:query` on pi's shared in-process event bus and pi-bg fills `reply` synchronously.
//
// Decisions:
// - No import from pi-bg: this file restates the contract's shapes and the tests pin them.
// - Queried lazily, on every call, never at construction (the contract's consumer rule); pi-bg may
//   load after pelegate.
// - No reply, an unknown `v`, or a malformed reply means nothing is running, so a child without
//   pi-bg behaves exactly as before. Malformed task entries are skipped one by one.
// - Only `foreground` and `background` tasks count; pi-bg's own list is trusted for that, but a
//   stale terminal state in it is filtered here too.
// - Never throws: a bus or pi-bg fault is read as nothing running.

import type { BackgroundTask, BackgroundTasks } from "@jszaday/pelegate/ports/runtime";

/** The part of pi's event bus this adapter uses. */
export interface PiEventEmitter {
  emit(channel: string, data: unknown): void;
}

/** Channel names of pi-bg's contract v1. */
export const PI_BG_QUERY_CHANNEL = "pi-bg:query";
const CONTRACT_VERSION = 1;
const RUNNING_STATES = new Set(["foreground", "background"]);

export class PiBgTasks implements BackgroundTasks {
  readonly #bus: PiEventEmitter;

  constructor(bus: PiEventEmitter) {
    this.#bus = bus;
  }

  /** The running list of pi-bg's answer; `undefined` when no usable answer came. */
  #answer(): unknown[] | undefined {
    try {
      const query: { v: 1; reply?: unknown } = { v: CONTRACT_VERSION };
      this.#bus.emit(PI_BG_QUERY_CHANNEL, query);
      const reply = query.reply as { v?: unknown; running?: unknown } | undefined;
      if (!reply || reply.v !== CONTRACT_VERSION || !Array.isArray(reply.running)) return undefined;
      return reply.running as unknown[];
    } catch {
      return undefined;
    }
  }

  /** Whether an enabled pi-bg answers: it does so from the end of its own session_start. */
  present(): boolean {
    return this.#answer() !== undefined;
  }

  running(): readonly BackgroundTask[] {
    try {
      const tasks: BackgroundTask[] = [];
      for (const raw of this.#answer() ?? []) {
        const task = raw as Record<string, unknown> | null;
        if (
          !task ||
          typeof task.id !== "string" ||
          task.id === "" ||
          typeof task.command !== "string" ||
          !RUNNING_STATES.has(task.state as string)
        )
          continue;
        tasks.push({
          id: task.id,
          command: task.command,
          ...(typeof task.description === "string" && task.description !== ""
            ? { description: task.description }
            : {}),
        });
      }
      return tasks;
    } catch {
      return [];
    }
  }
}
