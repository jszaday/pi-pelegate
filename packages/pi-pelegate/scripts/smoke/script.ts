// The scripted model for the smoke run: a pure function from (depth, run id, transcript) to the
// next assistant reply. The faux provider extension (faux-ext.ts) calls it on every model turn.
//
// How the model knows its depth: from PELEGATE_DEPTH, which pelegate's launch contract puts in
// every child's environment (design section 4.3); the root has none, so it is depth 0. The faux
// extension reads it once at load. The poet signs its haiku with its own PELEGATE_RUN_ID, so the
// harness can recompute the exact text from the poet terminal's `pelegate.run` label and prove the
// text that reached the root came from the great-grandchild.
//
// Turn rules, decided from the last message only, so any unexpected wake-up gets a harmless reply:
// - last is the tool result of delegate_agent: say we are waiting (the turn ends; the child root
//   defers this agent's result while its own child is open).
// - last carries a haiku block: a relay passes it up verbatim; the root gives its final report at
//   once (its child's terminal closes by itself, delegation.closeOnResult), or, with `rootStops`,
//   reports it and calls stop_agent on its child first.
// - last is the tool result of stop_agent: the root's final report, with the haiku again.
// - the first user message (no earlier tool call): below the poet's depth, delegate one level
//   down; at the poet's depth, write the haiku.
// - anything else: "Noted." (text only, so it ends the turn).

import { SMOKE } from "./config.ts";

export const HAIKU_BEGIN = "HAIKU-BEGIN";
export const HAIKU_END = "HAIKU-END";
export const FINAL_PREFIX = "Final report: the great-grandchild's haiku";
export const WAITING = "Delegated; waiting for the child's result.";
export const NOTED = "Noted.";

export type Block =
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; arguments: Record<string, string | number | boolean> };

/** Loosely typed transcript message: only the fields the script reads. */
export interface ScriptMessage {
  role: string;
  content?: unknown;
  toolName?: string;
}

/** The poet's haiku, signed with the last 8 characters of its run id. */
export function haiku(runId: string): string {
  const tag = runId.slice(-8);
  return `${HAIKU_BEGIN}\nInk on rice paper\nthree hands carry one poem\nhome to the first voice (${tag})\n${HAIKU_END}`;
}

export function textOf(message: ScriptMessage): string {
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: { type?: string; text?: string }) =>
      part?.type === "text" ? (part.text ?? "") : "",
    )
    .join("\n");
}

/** The first haiku block in `text`, markers included, or undefined. */
export function extractHaiku(text: string): string | undefined {
  const start = text.indexOf(HAIKU_BEGIN);
  if (start < 0) return undefined;
  const end = text.indexOf(HAIKU_END, start);
  if (end < 0) return undefined;
  return text.slice(start, end + HAIKU_END.length);
}

function taskFor(depth: number): string {
  const below = SMOKE.poetDepth - depth;
  if (below === 0) return "Write one haiku and return it as your final answer.";
  const chain = Array.from({ length: below }, () => "spawn a child who").join(" ");
  return `You are at depth ${depth}. ${chain} writes a haiku; return the haiku you get back unchanged.`;
}

export function decide(
  depth: number,
  runId: string,
  messages: readonly ScriptMessage[],
  rootStops: boolean = SMOKE.rootStops,
): Block[] {
  const last = messages.at(-1);
  if (!last) return [{ type: "text", text: NOTED }];
  if (last.role === "toolResult" && last.toolName === "delegate_agent")
    return [{ type: "text", text: WAITING }];
  if (last.role === "toolResult" && last.toolName === "stop_agent") {
    const poem = [...messages]
      .reverse()
      .map((m) => extractHaiku(textOf(m)))
      .find(Boolean);
    return [{ type: "text", text: `${FINAL_PREFIX}:\n${poem ?? "(missing)"}` }];
  }
  const poem = last.role === "assistant" ? undefined : extractHaiku(textOf(last));
  if (poem !== undefined) {
    if (depth > 0) return [{ type: "text", text: poem }];
    if (!rootStops) return [{ type: "text", text: `${FINAL_PREFIX}:\n${poem}` }];
    return [
      { type: "text", text: `The great-grandchild's haiku arrived:\n${poem}` },
      { type: "toolCall", name: "stop_agent", arguments: { agent: SMOKE.labels[1] } },
    ];
  }
  const firstTurn = last.role === "user" && !messages.some((m) => m.role === "toolResult");
  if (firstTurn) {
    if (depth >= SMOKE.poetDepth) return [{ type: "text", text: haiku(runId) }];
    return [
      {
        type: "toolCall",
        name: "delegate_agent",
        arguments: {
          definition: SMOKE.definition,
          label: SMOKE.labels[depth + 1],
          task: taskFor(depth + 1),
        },
      },
    ];
  }
  return [{ type: "text", text: NOTED }];
}
