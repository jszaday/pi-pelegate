// `pelegate child notify|ask|attach`: the shell face of the child tools for a FreeHand child
// (docs/cli.md, "Owner tools from the shell"). Internal and not in the command table: it is meant to
// be run by the model through FreeHand's bash tool, and the child preamble gives the exact command.
// This file parses the arguments into the tool's parameters and prints the answer; the transport
// (the call queue) and the filesystem are injected.

import { EXIT_OK, EXIT_SERVICE, EXIT_USAGE } from "./run.ts";

export const CHILD_CALL_COMMAND = "child";

export type ChildCallTool = "notify_owner" | "await_owner" | "attach_handoff";

export interface ChildCallDeps {
  /** Queues the call and returns the driver's answer; throws, with cause and action, when there is none. */
  call(
    tool: ChildCallTool,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>;
  /** Makes a path absolute against this process's working directory (the child's own). */
  absolute(path: string): string;
  out(text: string): void;
  err(text: string): void;
}

/** Quotes one word for a POSIX shell (the command the preamble names must survive spaces in paths). */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

const USAGE = [
  "Usage:",
  '  child notify "<message>" [--file <path>]...   tell the owner something; you keep working',
  '  child ask "<question>" [--file <path>]...     ask the owner; then end your turn, the reply arrives as your next message',
  "  child attach <result:label#n>...              choose results for your final handoff (no refs clears the choice)",
].join("\n");

export type ChildCallParse =
  | { ok: true; tool: ChildCallTool; args: Record<string, unknown> }
  | { ok: false; message: string };

const usageError = (what: string): ChildCallParse => ({
  ok: false,
  message: `pelegate child: ${what}.\n${USAGE}\nAction: run the command again with the arguments shown above.`,
});

/** Parses the argv after `child` into one tool call. */
export function parseChildCall(
  argv: readonly string[],
  absolute: (path: string) => string,
): ChildCallParse {
  const [verb, ...rest] = argv;
  if (verb !== "notify" && verb !== "ask" && verb !== "attach")
    return usageError(
      verb === undefined
        ? "a subcommand is required"
        : `unknown subcommand ${JSON.stringify(verb)}`,
    );
  const words: string[] = [];
  const files: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "--file") {
      const value = rest[++i];
      if (value === undefined || value === "") return usageError("--file needs a path");
      files.push(value.startsWith("result:") ? value : absolute(value));
    } else if (word.startsWith("--")) return usageError(`unknown option ${JSON.stringify(word)}`);
    else words.push(word);
  }
  if (verb === "attach") {
    if (files.length > 0) return usageError("attach takes result references, not --file");
    return { ok: true, tool: "attach_handoff", args: { refs: words } };
  }
  const text = words.join(" ");
  if (text.trim() === "")
    return usageError(verb === "ask" ? "ask needs the question" : "notify needs the message");
  const args: Record<string, unknown> = verb === "ask" ? { question: text } : { message: text };
  if (files.length > 0) args.files = files;
  return { ok: true, tool: verb === "ask" ? "await_owner" : "notify_owner", args };
}

/** Runs one call: the tool's text goes to stdout (exit 0), a tool error or a failed transport to stderr. */
export async function runChildCall(argv: readonly string[], deps: ChildCallDeps): Promise<number> {
  const parsed = parseChildCall(argv, deps.absolute);
  if (!parsed.ok) {
    deps.err(parsed.message);
    return EXIT_USAGE;
  }
  try {
    const answer = await deps.call(parsed.tool, parsed.args);
    if (answer.isError) {
      deps.err(answer.text);
      return EXIT_SERVICE;
    }
    deps.out(answer.text);
    return EXIT_OK;
  } catch (error) {
    deps.err(`pelegate child: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_SERVICE;
  }
}
