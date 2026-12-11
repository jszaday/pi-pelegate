// Tells pi-bg that pelegate just queued a message for the agent, over pi's event bus (contract v1
// channel `pi-bg:wake`), so a `bg_wait` in progress ends early as it does for user input.
//
// Decisions:
// - Emitted after every message pelegate queues to wake or steer an agent: owner notices
//   (`pi.sendMessage`) and the owner records a child injects (`pi.sendUserMessage`). Hidden
//   guidance (`triggerTurn: false`) needs no attention and does not emit.
// - Harmless without pi-bg (no listener) and never throws: a bus fault must not fail delivery.

import type { PiEventEmitter } from "./pi-bg-tasks.ts";

/** Channel name of pi-bg's contract v1. */
export const PI_BG_WAKE_CHANNEL = "pi-bg:wake";

/** Emits one wake; `reason` says what was queued. */
export function wakePiBg(bus: PiEventEmitter | undefined, reason: string): void {
  try {
    bus?.emit(PI_BG_WAKE_CHANNEL, { v: 1, source: "pelegate", reason });
  } catch {
    // A listener's failure must not turn a delivered message into a failed one.
  }
}
