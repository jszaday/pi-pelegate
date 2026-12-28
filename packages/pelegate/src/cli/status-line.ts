// `pelegate status-line` (#79): Claude Code's statusLine command. It runs in a fresh process every few
// seconds, so it loads the reader and the text alone: no settings, hc client, store or typebox.

import {
  ownerViewPath,
  readOwnerView,
  type OwnerViewPlace,
} from "../adapters/claude-owner-view.ts";
import { statusLineText } from "../presentation/status-line.ts";

export { ownerViewPath };

/** The line for the session at `place`, or "". Claude Code puts the terminal's width in COLUMNS. */
export async function statusLine(place: OwnerViewPlace, now: number): Promise<string> {
  const view = await readOwnerView(ownerViewPath(place), now);
  if (view === undefined) return "";
  const columns = Number(place.env.COLUMNS);
  return statusLineText(view, now, columns > 0 ? columns : undefined);
}
