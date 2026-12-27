// Tells a pi child that pi-bg will stop its unadopted leftover processes (#58), which pi-bg's own
// report does not say. Sent as a hidden message, which reaches the model whatever its system prompt.
//
// Decisions:
// - pi-bg's `pi-bg:query` answer carries no version and releases before 0.4.0 ignore
//   PI_BG_LEFTOVERS, so the version is read from the package.json of the extension that owns the
//   `bg_adopt` or `bash` tool. Anything unreadable or unknown means saying nothing.
//   This reads outside pi-bg's event contract; a policy field in that answer would replace it.
// - A child without `bg_adopt` is told only that the processes are stopped.

import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HiddenMessage } from "./pi-child-session.ts";

export const LEFTOVER_NOTICE_TYPE = "pelegate-leftover-policy";

const STOPPED =
  "pelegate notice: pi-bg runs with PI_BG_LEFTOVERS=stop here. A process that a bash result or task notice reports as outliving its task is stopped at the end of your next turn";
const DETACHED =
  'This includes a detached ("escaped") one, such as a server, whatever that report says about it surviving.';
export const ADOPT_NOTICE = `${STOPPED} unless you adopt it with bg_adopt. ${DETACHED} An adopted process stops when your session ends.`;
export const STOP_ONLY_NOTICE = `${STOPPED}. ${DETACHED}`;
export const WITHDRAWN_NOTICE =
  "pelegate notice: the earlier notice that leftover processes are stopped no longer applies.";

export type PiToolView = Pick<ExtensionAPI, "getActiveTools" | "getAllTools">;
export type ReadText = (path: string) => string | undefined;

/** Whether the extension entry at `path` (`src/index.ts`) belongs to a pi-bg that reads the variable. */
function readsPolicy(path: string, readText: ReadText): boolean {
  try {
    const manifest = JSON.parse(readText(join(dirname(path), "..", "package.json")) ?? "") as {
      name?: unknown;
      version?: unknown;
    };
    const [major, minor] = String(manifest.version).split(".").map(Number);
    return manifest.name === "@jszaday/pi-bg" && (major! > 0 || minor! >= 4); // pelegate-protocol: pi-bg 0.4.0 added PI_BG_LEFTOVERS
  } catch {
    return false;
  }
}

/** What to tell a child whose environment has `policy`, or nothing. */
export function leftoverNotice(
  policy: string | undefined,
  pi: PiToolView,
  readText: ReadText,
): string | undefined {
  if (policy !== "stop") return undefined;
  const active = new Set(pi.getActiveTools());
  const owned = new Set(
    pi
      .getAllTools()
      .filter(
        (tool) =>
          (tool.name === "bg_adopt" || tool.name === "bash") &&
          active.has(tool.name) &&
          readsPolicy(tool.sourceInfo.path, readText),
      )
      .map((tool) => tool.name),
  );
  if (owned.has("bg_adopt")) return ADOPT_NOTICE;
  return owned.has("bash") && !active.has("bg_adopt") ? STOP_ONLY_NOTICE : undefined;
}

/** The part of the child session this uses (the child runtime's `RetirementHost`). */
export interface NoticeHost {
  onContext(provider: () => HiddenMessage | undefined): unknown;
  sendHidden(message: HiddenMessage): void;
  guidanceVisible(customType: string, sessionId: string): boolean;
}

/**
 * Stores the notice before the first request, and repeats it once compaction drops it. A resumed
 * session that no longer stops leftovers withdraws the notice its history still holds.
 */
export function announceLeftovers(
  host: NoticeHost | undefined,
  sessionId: string,
  notice: string | undefined,
): void {
  if (!host) return;
  const message = (content: string): HiddenMessage => ({
    customType: LEFTOVER_NOTICE_TYPE,
    content,
    details: { sessionId },
  });
  if (notice !== undefined) {
    host.sendHidden(message(notice));
    host.onContext(() => message(notice));
  } else if (host.guidanceVisible(LEFTOVER_NOTICE_TYPE, sessionId)) {
    host.sendHidden(message(WITHDRAWN_NOTICE));
  }
}
