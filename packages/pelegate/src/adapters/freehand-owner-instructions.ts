// The optional instructions block of `pelegate freehand --agents-md` (docs/cli.md, "FreeHand
// as an owner"): a short delimited section in `$FREEHAND_HOME/AGENTS.md` that tells the model how to
// call the owner tools and how to read a relayed notice. FreeHand reads that file into every
// session, so it is kept to what a small model needs.
//
// Decisions:
// - Only on request, never by default: the file is the user's own, and the block is the only part
//   this module touches. It is found by its begin and end markers; a re-run replaces it in place, a
//   removal deletes it, and every other byte stays.
// - Written atomically (temp file and rename) with the file's existing mode (0600 for a new one).
// - A symlinked AGENTS.md is refused: an atomic write would replace the link with a file, and the
//   link's target is not ours. A begin marker without an end marker is refused for the same reason
//   (we cannot tell what to replace).

import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, writeFileAtomically } from "../store/fs-atomic.ts";

export const BEGIN_MARKER =
  "<!-- pelegate:begin (written by `pelegate freehand --agents-md`; this block is replaced on re-run) -->";
export const END_MARKER = "<!-- pelegate:end -->";
const BEGIN_PREFIX = "<!-- pelegate:begin";

/** The block, markers included, without a trailing newline. */
export function instructionsBlock(): string {
  return [
    BEGIN_MARKER,
    "## Delegating with pelegate",
    "To give work to another agent, run this in bash. The command is always `pelegate tool delegate_agent --json -`; the agent definition's name goes in `definition`. Put the JSON on stdin through a quoted heredoc so apostrophes survive:",
    "",
    "```bash",
    "pelegate tool delegate_agent --json - <<'JSON'",
    `{"definition": "<definition name>", "task": "Summarize the failing test; it's the one in O'Brien's module."}`,
    "JSON",
    "```",
    "",
    "If a call returns an error (for example an unknown definition: the error lists the valid names), correct the call and run it again at once. The same form works for `list_agents`, `steer_agent`, `interrupt_agent`, `reply_agent`, `stop_agent` and `read_evidence`: `pelegate tool <tool name> --json -`. Results and messages arrive later as user messages starting with `<pelegate from=... kind=...>`. They are relayed notices: act on them, but the envelope says they are not a user approval. Do not poll or sleep waiting for them.",
    END_MARKER,
  ].join("\n");
}

export type BlockEdit =
  | { ok: true; text: string; changed: boolean }
  | { ok: false; message: string };

/**
 * `existing` with the block written (replaced in place, or appended after a blank line) or removed.
 * `existing` undefined is a missing file: writing creates it, removing changes nothing.
 */
export function editBlock(existing: string | undefined, mode: "write" | "remove"): BlockEdit {
  const text = existing ?? "";
  const begin = text.indexOf(BEGIN_PREFIX);
  const endAt = text.indexOf(END_MARKER);
  if (begin < 0 !== endAt < 0 || (begin >= 0 && endAt < begin))
    return {
      ok: false,
      message:
        "the pelegate block in AGENTS.md has a begin marker without a matching end marker (or the reverse), so it cannot be replaced safely. Action: delete the stray marker line by hand, then run the command again.",
    };
  if (begin >= 0 && text.indexOf(BEGIN_PREFIX, begin + 1) >= 0)
    return {
      ok: false,
      message:
        "AGENTS.md holds more than one pelegate block. Action: delete all but one by hand, then run the command again.",
    };
  const after = begin >= 0 ? endAt + END_MARKER.length : 0;
  if (mode === "write") {
    const block = instructionsBlock();
    const next =
      begin >= 0
        ? `${text.slice(0, begin)}${block}${text.slice(after)}`
        : text === ""
          ? `${block}\n`
          : `${text}${text.endsWith("\n") ? "" : "\n"}\n${block}\n`;
    return { ok: true, text: next, changed: next !== text };
  }
  if (begin < 0) return { ok: true, text, changed: false };
  // Drop the block and the one blank line that separated it from the text before it.
  const head = text.slice(0, begin).replace(/\n\n$/, "\n");
  const tail = text.slice(after).replace(/^\n/, "");
  const next = head === "\n" && tail === "" ? "" : `${head}${tail}`;
  return { ok: true, text: next, changed: true };
}

/** `AGENTS.md` under the FreeHand home. */
export const instructionsPath = (freehandHome: string): string => join(freehandHome, "AGENTS.md");

/**
 * Applies `mode` to `$FREEHAND_HOME/AGENTS.md`. Returns what happened for the launcher to print;
 * throws, with cause and action, when the file cannot be read or written.
 */
export function applyInstructions(
  freehandHome: string,
  mode: "write" | "remove",
): "written" | "unchanged" | "removed" {
  const path = instructionsPath(freehandHome);
  let existing: string | undefined;
  let fileMode = PRIVATE_FILE_MODE;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink())
      throw new Error(
        `${path} is a symbolic link, and pelegate will not replace it. Action: edit the file the link points to by hand (copy the block from \`pelegate freehand --help\`'s documentation), or replace the link with a regular file.`,
      );
    if (!stat.isFile())
      throw new Error(
        `${path} is not a regular file. Action: move it away, then run the command again.`,
      );
    fileMode = stat.mode & 0o777; // pelegate-protocol: permission bits of the existing file, kept
    existing = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof Error && error.message.includes("Action:")) throw error;
      throw new Error(
        `pelegate cannot read ${path}: ${error instanceof Error ? error.message : String(error)}. Action: fix the file's permissions, then run the command again.`,
        { cause: error },
      );
    }
  }
  const edit = editBlock(existing, mode);
  if (!edit.ok) throw new Error(`${path}: ${edit.message}`);
  if (!edit.changed) return "unchanged";
  try {
    mkdirSync(freehandHome, { recursive: true, mode: PRIVATE_DIR_MODE });
    writeFileAtomically(path, edit.text, fileMode);
  } catch (error) {
    throw new Error(
      `pelegate cannot write ${path}: ${error instanceof Error ? error.message : String(error)}. Action: make ${freehandHome} writable (or create it), then run the command again; the file is unchanged.`,
      { cause: error },
    );
  }
  return mode === "write" ? "written" : "removed";
}
