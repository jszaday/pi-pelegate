// The Notifier the CLI hands to PeerServiceImpl in place of pi's: it keeps the first peer message
// and refuses the rest, so the peer service leaves the extras unprocessed in the inbox for the
// next `watch` instead of marking a message delivered that nobody saw.

import type { Notifier, OwnerNotice } from "../ports/runtime.ts";

export class FirstNoticeNotifier implements Notifier {
  readonly first: Promise<OwnerNotice>;
  readonly #alert: (text: string, level: "info" | "warning" | "error") => void;
  #resolve!: (notice: OwnerNotice) => void;
  #taken = false;

  constructor(alert: (text: string, level: "info" | "warning" | "error") => void) {
    this.#alert = alert;
    this.first = new Promise((resolve) => (this.#resolve = resolve));
  }

  deliver(notice: OwnerNotice, onDelivered?: () => void): void {
    if (this.#taken)
      throw new Error(
        "pelegate watch already received its message and exits after one; the next message stays in the inbox. Action: run `pelegate watch` again to read it.",
      );
    this.#taken = true;
    this.#resolve(notice);
    onDelivered?.();
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    this.#alert(text, level);
  }
}
