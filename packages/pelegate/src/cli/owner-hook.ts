// `hook prompt` and `hook stop` of a session that is not a delegated child (docs/cli.md, "Confirming a
// delivery"). Every turn of a person's session waits for them, so this module loads the owner's file
// helpers and nothing else: no settings, hc client, store or typebox.

import { ownerPrompt, ownerStop } from "../adapters/claude-owner-notifier.ts";

export interface OwnerTurn {
  action: "prompt" | "stop";
  dataRoot: string;
  sessionId: string;
  /** What `UserPromptSubmit` read on stdin; unused by `stop`. */
  prompt: string;
  now: number;
  err(text: string): void;
}

/** Marks the turn and confirms delivered texts. Never fails: a failure is one line, and exit 0. */
export function ownerTurn({ action, prompt, err, ...at }: OwnerTurn): number {
  try {
    if (action === "stop") ownerStop(at);
    else ownerPrompt({ ...at, prompt, warn: err });
  } catch (error) {
    // Said here: the exit guard's own advice is about a delegated child's turn.
    const cause = (error instanceof Error ? error.message : String(error)).replaceAll("\n", " ");
    err(
      `pelegate hook ${action}: ${cause} Action: check that the pelegate data root is writable; a delivered message may be repeated once.`,
    );
  }
  return 0;
}
