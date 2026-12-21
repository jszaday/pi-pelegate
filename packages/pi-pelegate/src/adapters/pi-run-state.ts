// Whether pi is busy without a run (#385): a manual compaction, or a branch summary for `/tree`.
//
// `ctx.isIdle()` is false in both, as it is while a run streams, but there is no run to queue a
// message into. A waking `sendMessage` then starts a turn beside the compaction, on the context being
// replaced (or on the branch being left, where the message is lost), and `sendUserMessage` is refused
// with an error only pi's own handler sees. So senders wait while `busyWithoutRun` is true.
//
// The state is read, not derived from compaction events: `session_compact` comes while pi is still
// compacting and no event follows it, and a cancelled branch summary has none at all.
//
// A run being prepared, before its `agent_start`, looks the same, automatic compaction before the
// prompt included. Messages wait it out too: pi would queue them, but if the preparation fails that
// queue sits there with no event to say so. An automatic compaction later in a run holds nothing.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Unsubscribe } from "@jszaday/pelegate/ports/runtime";

export class PiRunState {
  #running = false;

  /** `onRun`: a run just started, so a waiting message can be queued into it. */
  attach(pi: Pick<ExtensionAPI, "on">, onRun?: () => void): Unsubscribe[] {
    const started = () => {
      this.#running = true;
      onRun?.();
    };
    return [
      pi.on("agent_start", started),
      // Also covers a run already streaming when the adapter attached.
      pi.on("turn_start", started),
      pi.on("agent_settled", () => {
        this.#running = false;
      }),
    ];
  }

  /** False with a stale context: nothing would ever say that the wait is over. */
  busyWithoutRun(ctx: ExtensionContext | undefined): boolean {
    if (!ctx || this.#running) return false;
    try {
      return !ctx.isIdle();
    } catch {
      return false;
    }
  }
}
