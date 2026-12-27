// Tells a pi child that its leftover processes may be stopped (#58), which pi-bg's own report does
// not say. Sent as a hidden message, which reaches the model whatever its system prompt.
//
// Decisions:
// - The wording says "may", so it is true with every pi-bg: 0.4.0 or later stops them under
//   PI_BG_LEFTOVERS=stop, earlier releases ignore the variable and follow their own config.
// - pi-bg is detected through its event contract only, before a run: every extension's
//   `session_start` is over by then, so no answer means absent, disabled or too old to answer.
// - A child without an active `bg_adopt` is not told to use it.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PiBgTasks } from "./pi-bg-tasks.ts";
import type { HiddenMessage } from "./pi-child-session.ts";

export const LEFTOVER_NOTICE_TYPE = "pelegate-leftover-policy";

export const STOP_ONLY_NOTICE =
  "pelegate notice: a process that outlives its bash task may be stopped after your next turn, also a detached one such as a server, whatever pi-bg's report says.";
export const ADOPT_NOTICE = `${STOP_ONLY_NOTICE} If you need it, adopt it with bg_adopt; an adopted process stops when your session ends.`;

/** The part of the child session this uses. */
export interface NoticeHost {
  onRunStart(provide: () => HiddenMessage | undefined): unknown;
  onContext(provider: () => HiddenMessage | undefined): unknown;
  guidanceVisible(customType: string, sessionId: string): boolean;
}

/**
 * Adds the notice to the first run that finds pi-bg, and repeats it once compaction drops it.
 * `host` is undefined for a session adapter that offers no notices.
 */
export function installLeftoverNotice(
  pi: Pick<ExtensionAPI, "getActiveTools" | "events">,
  policy: string | undefined,
  sessionId: string,
  host: NoticeHost | undefined,
): void {
  if (policy !== "stop" || !host) return;
  let told = false;
  host.onRunStart(() => {
    if (told || !new PiBgTasks(pi.events).present()) return undefined;
    told = true;
    const message: HiddenMessage = {
      customType: LEFTOVER_NOTICE_TYPE,
      content: pi.getActiveTools().includes("bg_adopt") ? ADOPT_NOTICE : STOP_ONLY_NOTICE,
      details: { sessionId },
    };
    host.onContext(() => message);
    // A resumed session still holds it.
    return host.guidanceVisible(LEFTOVER_NOTICE_TYPE, sessionId) ? undefined : message;
  });
}
