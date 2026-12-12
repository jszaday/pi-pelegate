// The program-status report a terminal host reads from a program's output: `ESC ] 7501 ; state=<state>
// [: app=<app>] ESC \`. hc ingests it from the terminal's output stream without a handshake (observed
// on hc 0.1.23 with a private core: `status` appears in `terminal.list`, and the working to idle
// transition counts a turn), the same report pi and Claude Code's wrapper emit. FreeHand prints none, so
// the driver speaks for it: `working` while a `freehand` run is alive, `idle` otherwise. The mailbox
// lifecycle stays primary (design section 3); this only gives hc and the status line something true.

import type { FreehandActivity } from "./freehand-child-session.ts";

/** The app name hc shows for the terminal. */
export const FREEHAND_APP = "freehand";

export function programStatusSequence(state: FreehandActivity | "clear"): string {
  return `\u001b]7501;state=${state}:app=${FREEHAND_APP}\u001b\\`; // pelegate-protocol: hc program-status report
}
