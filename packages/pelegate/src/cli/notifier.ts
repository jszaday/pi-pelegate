// The Notifier the CLI hands to PeerServiceImpl in place of pi's: it prints the first peer message
// itself and refuses the rest, so the peer service leaves the extras unprocessed in the inbox for
// the next `watch` instead of marking a message delivered that nobody saw.
//
// At-least-once: `deliver` returns normally only after the injected writer has output the notice,
// and the peer service marks a record processed only when `deliver` returns. A failed write throws,
// the record stays unprocessed and the service retries it.

import type { Logger, Notifier, OwnerNotice } from "../ports/runtime.ts";

type Level = "info" | "warning" | "error";

/** The cause text of the refusal of every notice after the first; also how hook mode recognizes it. */
export const REFUSAL_CAUSE =
  "pelegate watch already received its message and exits after one; the next message stays in the inbox.";

export class FirstNoticeNotifier implements Notifier {
  readonly first: Promise<OwnerNotice>;
  readonly #alert: (text: string, level: Level) => void;
  #write: ((notice: OwnerNotice) => void) | undefined;
  #resolve!: (notice: OwnerNotice) => void;
  #taken: OwnerNotice | undefined;

  constructor(alert: (text: string, level: Level) => void) {
    this.#alert = alert;
    this.first = new Promise((resolve) => (this.#resolve = resolve));
  }

  /** The notice already printed, if any: it wins over a timeout that fires just after it. */
  get delivered(): OwnerNotice | undefined {
    return this.#taken;
  }

  /** Sets how the first notice is output; must be called before the peer service starts. */
  arm(write: (notice: OwnerNotice) => void): void {
    this.#write = write;
  }

  deliver(notice: OwnerNotice, onDelivered?: () => void): void {
    if (this.#taken !== undefined)
      throw new Error(`${REFUSAL_CAUSE} Action: run \`pelegate watch\` again to read it.`);
    if (this.#write === undefined)
      throw new Error(
        "pelegate has no output armed for this message. Action: report this as a bug; the message stays in the inbox.",
      );
    this.#write(notice); // a throw here leaves the notice undelivered, so the service retries it
    this.#taken = notice;
    this.#resolve(notice);
    onDelivered?.();
  }

  alert(text: string, level: Level): void {
    this.#alert(text, level);
  }
}

/** The alert sink for hook mode: drops the refusal of a second message, passes everything else. */
export function withoutRefusalAlerts(
  alert: (text: string, level: Level) => void,
): (text: string, level: Level) => void {
  return (text, level) => {
    if (!text.includes(REFUSAL_CAUSE)) alert(text, level);
  };
}

/**
 * The logger for hook mode: stderr carries the wake text, so the peer service's warning about the
 * second message being refused must not reach it. The message stays in the inbox either way.
 */
export function withoutRefusalLogs(logger: Logger): Logger {
  return {
    ...logger,
    warn: (message, fields) => {
      if (fields !== undefined && JSON.stringify(fields).includes(REFUSAL_CAUSE)) return;
      logger.warn(message, fields);
    },
  };
}
