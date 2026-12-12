// How the launcher's line-mode client shows FreeHand's session events (docs/cli.md, "FreeHand as an
// owner"): text deltas stream, tool calls and results are one line each, and a user message that is
// a pelegate envelope (a relayed notice) is labelled as such. Pure: events in, text out.
//
// Everything that came from the model, a tool or a peer is stripped of control characters before it
// is written to the terminal, so no escape sequence in a tool result can drive the screen (hc reads
// terminal status from it) or hide text.

import type { FreehandWebEvent } from "./freehand-web-client.ts";

/** Longest piece of a tool call or result shown on its line. */
const LINE_MAX = 160; // pelegate-protocol: a one-line summary of a tool call or result
const TEXT_MAX = 300; // pelegate-protocol: a one-line summary of a user message

/** `text` without control characters (newlines and tabs become spaces) and with whitespace collapsed. */
export function plain(text: string): string {
  return text
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function oneLine(text: string, max: number): string {
  const flat = plain(text);
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Text deltas with control characters removed but line breaks kept. */
function stream(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]/gu, "");
}

export class EventView {
  #midText = false;
  #busy = false;

  /** True while a turn is running, as far as the events say. */
  get busy(): boolean {
    return this.#busy;
  }

  /** The text to write for `event`, or "" when it shows nothing. */
  render(event: FreehandWebEvent): string {
    switch (event.type) {
      case "hello": {
        const state = event.state as { busy?: unknown } | undefined;
        this.#busy = state?.busy === true;
        return "";
      }
      case "user": {
        this.#busy = true;
        this.#midText = false;
        const text = typeof event.text === "string" ? event.text : "";
        const who = text.trimStart().startsWith("<pelegate") ? "pelegate" : "you";
        const late = event.queued === true ? " (read mid-turn)" : "";
        return `\n── ${who}${late}: ${oneLine(text, TEXT_MAX)}\n`;
      }
      case "text": {
        const delta = typeof event.delta === "string" ? stream(event.delta) : "";
        if (delta === "") return "";
        const lead = this.#midText ? "" : "\n◆ ";
        this.#midText = true;
        return lead + delta;
      }
      case "tool_start": {
        this.#midText = false;
        const args = event.args as { command?: unknown } | string | undefined;
        const command = typeof args === "object" && args !== null ? args.command : args;
        return `\n  $ ${oneLine(typeof command === "string" ? command : "", LINE_MAX)}\n`;
      }
      case "tool_end":
        this.#midText = false;
        return `  → ${oneLine(typeof event.output === "string" ? event.output : "", LINE_MAX)}\n`;
      case "queue_changed": {
        const queued = (event.state as { queued?: unknown } | undefined)?.queued;
        return Array.isArray(queued) && queued.length > 0
          ? `  [${queued.length} message(s) waiting for the model's next step]\n`
          : "";
      }
      case "idle":
        this.#busy = false;
        this.#midText = false;
        return "\n── idle ──\n";
      default:
        return "";
    }
  }
}
