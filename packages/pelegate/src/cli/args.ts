// Pure argument parsing for the pelegate CLI. No I/O; the result is a command, help text or a
// usage error that states the cause and the action. The command table (commands.ts) is the single
// source for the commands, their options and the help text; this file only tokenizes against it.

import {
  COMMANDS,
  DEFAULT_REWAKE_TIMEOUT_MS,
  DEFAULT_WATCH_TIMEOUT_MS,
  PARENTS,
} from "./commands.ts";
import type { CommandSpec, ParsedInput } from "./commands.ts";
import { renderHelp } from "./help.ts";

export { DEFAULT_REWAKE_TIMEOUT_MS, DEFAULT_WATCH_TIMEOUT_MS };

/** The longest delay `setTimeout` honors; a larger one fires at once, so it is refused here. */
export const MAX_TIMEOUT_MS = 2147483647; // pelegate-protocol: the 32-bit signed limit of Node timers

export type OutputMode = "json" | "text";

export type Command =
  | { name: "whoami" }
  | { name: "peers" }
  | { name: "message"; peer: string; text: string }
  | { name: "watch"; timeoutMs: number }
  | { name: "mcp" }
  | { name: "status-line" }
  | { name: "hook"; action: "settings" }
  | { name: "hook"; action: "mcp-config" }
  | { name: "hook"; action: "stop" }
  | { name: "hook"; action: "prompt" }
  | { name: "hook"; action: "rewake"; timeoutMs: number }
  | { name: "trace"; action: "status" }
  | { name: "trace"; action: "keep" }
  | { name: "trace"; action: "export"; file: string; from?: string }
  | { name: "trace"; action: "clear" };

/** A trace command: it works on files and needs no runtime (trace.ts). */
export type TraceCommand = Extract<Command, { name: "trace" }>;

/** Every other command but `status-line`, which reads one file (status-line.ts). */
export type RuntimeCommand = Exclude<Command, TraceCommand | { name: "status-line" }>;

export interface ParsedArgs {
  command: Command;
  output: OutputMode;
}

/**
 * `ok: false` with `help: true` is help or version output (stdout, exit 0); with `help: false` it
 * is a usage error (stderr, exit 64).
 */
export type ParseResult =
  | { ok: true; args: ParsedArgs }
  | { ok: false; help: boolean; message: string };

const usage = (message: string): ParseResult => ({ ok: false, help: false, message });
const shown = (message: string): ParseResult => ({ ok: false, help: true, message });

/** Misspellings within this edit distance of a known name get a "Did you mean" hint. */
const MAX_SUGGEST_DISTANCE = 2; // pelegate-protocol: cargo/git-style typo tolerance

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row.push(
        Math.min(
          row[j - 1]! + 1,
          previous[j]! + 1,
          previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    previous = row;
  }
  return previous[b.length]!;
}

/** The closest candidate within `MAX_SUGGEST_DISTANCE`, as ` Did you mean \`x\`?`, or "". */
function didYouMean(word: string, candidates: readonly string[]): string {
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    const distance = editDistance(word, name);
    if (distance <= MAX_SUGGEST_DISTANCE && (best === undefined || distance < best.distance))
      best = { name, distance };
  }
  return best === undefined ? "" : ` Did you mean \`${best.name}\`?`;
}

const isFlag = (token: string): boolean => token.startsWith("-") && token !== "-";
const label = (spec: CommandSpec): string => spec.path.join(" ");

/** Words that open a command group, such as `hook`. */
const groupWords = (): string[] =>
  Object.keys(PARENTS).filter((word) =>
    COMMANDS.some((c) => c.path.length > 1 && c.path[0] === word),
  );
const topWords = (): string[] => [
  ...new Set(COMMANDS.filter((c) => !c.hidden || c.path.length === 1).map((c) => c.path[0]!)),
];

function unknownCommand(word: string): ParseResult {
  return usage(
    `Unknown command ${JSON.stringify(word)}.${didYouMean(word, topWords())} Action: run \`pelegate --help\` to list the commands.`,
  );
}

/**
 * Parses `argv` (after node and the script). `version` is what `--version` prints, read by the
 * caller from package.json so this module stays free of I/O.
 *
 * Rules: `-h`/`--help` anywhere before a bare `--` shows the help of the command resolved so far;
 * `-V`/`--version` is valid only as the first token; the command is the first word that is not an
 * option (and, for `hook`, the next word); every other token belongs to that command.
 */
export function parseArgs(argv: readonly string[], version = "unknown"): ParseResult {
  const dashes = argv.indexOf("--");
  const head = dashes < 0 ? argv : argv.slice(0, dashes);
  if (head[0] === "-V" || head[0] === "--version") return shown(`pelegate ${version}`);

  // The command words: the first non-option word, then a group's action.
  const wordIndexes: number[] = [];
  for (let i = 0; i < head.length; i++) {
    if (isFlag(head[i]!)) continue;
    if (wordIndexes.length === 0) {
      wordIndexes.push(i);
      if (!groupWords().includes(head[i]!)) break;
    } else {
      if (COMMANDS.some((c) => c.path[0] === head[wordIndexes[0]!] && c.path[1] === head[i])) {
        wordIndexes.push(i);
      }
      break;
    }
  }
  const words = wordIndexes.map((i) => head[i]!);
  const wantsHelp = head.includes("-h") || head.includes("--help");

  if (words[0] === "help") {
    // `help --help` is the page of `help` itself.
    const target = wantsHelp ? ["help"] : head.filter((t, i) => i !== wordIndexes[0] && !isFlag(t));
    const page = renderHelp(target);
    return page === undefined ? unknownCommand(target.join(" ")) : shown(page);
  }
  if (wantsHelp) {
    const page = renderHelp(words);
    if (page !== undefined) return shown(page);
    if (words.length > 0) return unknownCommand(words.join(" "));
    return shown(renderHelp([])!);
  }
  if (words[0] === "version") {
    const rest = argv.filter((_, i) => !wordIndexes.includes(i));
    return rest.length > 0 ? noArguments("version", rest) : shown(`pelegate ${version}`);
  }
  if (words.length === 0)
    return usage(
      "No command given. Action: run `pelegate --help` to list the commands, for example `pelegate peers`.",
    );

  const spec = COMMANDS.find((c) => c.path.join("\0") === words.join("\0"));
  if (spec === undefined) {
    if (words.length === 1 && groupWords().includes(words[0]!)) {
      const next = head.find((t, i) => i > wordIndexes[0]! && !isFlag(t));
      const actions = COMMANDS.filter((c) => c.path[0] === words[0]).map(
        (c) => `\`pelegate ${label(c)}\``,
      );
      return usage(
        `\`${words[0]}\` needs an action, got ${next === undefined ? "nothing" : JSON.stringify(next)}. Action: run ${actions.slice(0, -1).join(", ")} or ${actions.at(-1)}.`,
      );
    }
    return unknownCommand(words[0]!);
  }
  if (spec.build === undefined) return unknownCommand(words[0]!);

  const rest = argv.filter((_, i) => !wordIndexes.includes(i));
  return parseCommand(spec, rest);
}

const noArguments = (name: string, rest: readonly string[]) =>
  usage(
    `\`${name}\` takes no arguments or options, got ${JSON.stringify(rest.join(" "))}. Action: run plain \`pelegate ${name}\`.`,
  );

function parseCommand(spec: CommandSpec, rest: readonly string[]): ParseResult {
  const name = label(spec);
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  let text = false;
  const takesNothing = spec.flags.length === 0 && !spec.text;
  if (takesNothing) {
    if (rest.length > 0) return noArguments(name, rest);
  }
  let optionsOpen = true;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (optionsOpen && token === "--") {
      optionsOpen = false;
      continue;
    }
    if (!optionsOpen || !isFlag(token)) {
      positionals.push(token);
      if (spec.flagsEndAtPositional) optionsOpen = false;
      continue;
    }
    if (token === "--text" && spec.text) {
      text = true;
      continue;
    }
    const flag = spec.flags.find((f) => f.long === token);
    if (flag === undefined) {
      const known = [...spec.flags.map((f) => f.long), ...(spec.text ? ["--text"] : [])];
      const why =
        token === "--text" && spec.noTextReason !== undefined
          ? ` \`${name}\` has no --text mode: ${spec.noTextReason}.`
          : didYouMean(token, known);
      return usage(
        `Unknown option ${JSON.stringify(token)} for \`${name}\`.${why} Action: run \`pelegate ${name} --help\` to see the options.`,
      );
    }
    const raw = rest[++i];
    if (flag.words !== undefined) {
      if (raw === undefined || raw === "" || isFlag(raw))
        return usage(
          `\`${flag.long}\` needs ${flag.words}, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}. Action: run \`pelegate ${name} --help\` to see what to pass.`,
        );
      flags.set(flag.long, raw);
      continue;
    }
    if (raw === undefined || !/^[1-9][0-9]*$/.test(raw))
      return usage(
        `\`${flag.long}\` needs a positive whole number of milliseconds, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}. Action: pass e.g. \`${flag.long} 60000\`.`,
      );
    if (Number(raw) > MAX_TIMEOUT_MS)
      return usage(
        `\`${flag.long}\` is at most ${MAX_TIMEOUT_MS} milliseconds (about 24 days), got ${JSON.stringify(raw)}. Action: pass a smaller value.`,
      );
    flags.set(flag.long, raw);
  }
  if (positionals.length > 0 && spec.args === "") {
    return usage(
      `\`${name}\` takes no arguments, got ${JSON.stringify(positionals.join(" "))}. Action: remove them.`,
    );
  }
  const input: ParsedInput = { flags, positionals };
  const built = spec.build!(input);
  if ("error" in built) return usage(built.error);
  return { ok: true, args: { command: built.command, output: text ? "text" : "json" } };
}
