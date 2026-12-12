// The `pre_bash` hook that enforces the FreeHand command policy (docs/cli.md, "FreeHand command
// policy"). FreeHand runs the hook command through a shell, writes a JSON event to its stdin (`event`,
// `session`, `cwd`, `command`) and treats a non-zero exit as a refusal whose stderr, at most 1000
// characters, goes back to the model (FreeHand `hooks.py`). This module is the contract around the
// pure policy: argument parsing, the stdin payload, the exit code and message, the refusal log, and the
// note the driver adds to the owner's result. The process wiring is the internal `freehand-policy`
// command in cli/main.ts.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { evaluateCommand, type PolicyDecision } from "./freehand-policy.ts";

/** The internal CLI command FreeHand runs as its `pre_bash` hook. */
export const FREEHAND_POLICY_COMMAND = "freehand-policy";
/** The refusal log inside the child's FreeHand home (JSON lines). */
export const POLICY_LOG_FILE = "policy-refusals.jsonl";

export interface FreehandPolicySwitches {
  network: "deny" | "allow";
  writes: "confine" | "allow";
}

export const DEFAULT_POLICY: FreehandPolicySwitches = { network: "deny", writes: "confine" };

/** True when the policy refuses nothing, so no hook needs to be installed. */
export const policyIsOff = (p: FreehandPolicySwitches): boolean =>
  p.network === "allow" && p.writes === "allow";

const HOOK_EXIT_REFUSED = 2; // pelegate-protocol: any non-zero exit makes FreeHand refuse the command
const LOGGED_COMMAND_CHARS = 300; // pelegate-protocol: bound on the command text kept in the refusal log
const LOGGED_REASON_CHARS = 400; // pelegate-protocol: bound on the reason text kept in the refusal log
const NOTE_ENTRIES = 5; // pelegate-protocol: refusals named in the owner's result note; the rest are counted
const NOTE_ENTRY_CHARS = 110; // pelegate-protocol: characters of one refusal in the owner's result note
const MESSAGE_CHARS = 950; // pelegate-protocol: FreeHand returns at most 1000 characters of a refusal to the model

export interface PolicyHookArgs {
  cwd: string;
  allow: string[];
  home?: string;
  log?: string;
  policy: FreehandPolicySwitches;
}

export type PolicyHookArgsResult =
  | { ok: true; value: PolicyHookArgs }
  | { ok: false; message: string };

/** The hook's argv after `freehand-policy`. */
export function parsePolicyHookArgs(argv: readonly string[]): PolicyHookArgsResult {
  const value: PolicyHookArgs = { cwd: "", allow: [], policy: { ...DEFAULT_POLICY } };
  const problems: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const v = argv[i + 1];
    if (!["--cwd", "--allow", "--home", "--log", "--network", "--writes"].includes(flag)) {
      problems.push(`unknown argument ${JSON.stringify(flag)}`);
      continue;
    }
    if (v === undefined) {
      problems.push(`${flag} needs a value`);
      continue;
    }
    i++;
    if (flag === "--cwd") value.cwd = v;
    else if (flag === "--allow") value.allow.push(v);
    else if (flag === "--home") value.home = v;
    else if (flag === "--log") value.log = v;
    else if (flag === "--network") {
      if (v === "deny" || v === "allow") value.policy.network = v;
      else problems.push(`--network must be deny or allow, got ${JSON.stringify(v)}`);
    } else if (v === "confine" || v === "allow") value.policy.writes = v;
    else problems.push(`--writes must be confine or allow, got ${JSON.stringify(v)}`);
  }
  if (!value.cwd.startsWith("/")) problems.push("--cwd must be an absolute path");
  if (problems.length > 0) return { ok: false, message: problems.join("; ") };
  return { ok: true, value };
}

export interface PolicyHookRun {
  /** 0 allows the command; any other code refuses it. */
  code: number;
  /** For FreeHand to return to the model when `code` is not 0. */
  stderr: string;
}

const ACTION: Record<string, string> = {
  writes:
    "Action: write only under the working directory or the temp dir (use relative paths), or say in your final answer that the task needs a write elsewhere so the owner can decide.",
  network:
    "Action: work with local files and installed tools only, or say in your final answer that the task needs the network so the owner can decide.",
  unparsed:
    "Action: rewrite the command more simply (no nested shells, no unresolved variables in paths), or say in your final answer what you could not do.",
  error:
    "Action: do not retry this command; say in your final answer that the command policy failed, so the owner can look at it.",
};

function refusalText(rule: string, reason: string): string {
  return `pelegate policy refused this command; it was not run. Cause: ${reason}. ${ACTION[rule] ?? ACTION.error!}`.slice(
    0,
    MESSAGE_CHARS,
  );
}

export interface PolicyHookDeps {
  stdin: string;
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  /** Directories the system uses for temporary files. */
  tmpdirs: readonly string[];
  now(): string;
  /** Appends one line to the refusal log; may throw. */
  appendLog(path: string, line: string): void;
}

/** Decides one `pre_bash` event. Any problem (arguments, payload, evaluation) is a refusal, never an allow. */
export function runPolicyHook(deps: PolicyHookDeps): PolicyHookRun {
  const parsed = parsePolicyHookArgs(deps.argv);
  let logPath: string | undefined;
  let command = "";
  const refuse = (rule: string, reason: string): PolicyHookRun => {
    if (logPath !== undefined) {
      try {
        deps.appendLog(
          logPath,
          `${JSON.stringify({ at: deps.now(), rule, reason: reason.slice(0, LOGGED_REASON_CHARS), command: command.slice(0, LOGGED_COMMAND_CHARS) })}\n`,
        );
      } catch {
        // the refusal still reaches the model; the owner's note is the only thing lost
      }
    }
    return { code: HOOK_EXIT_REFUSED, stderr: refusalText(rule, reason) };
  };
  if (!parsed.ok)
    return refuse("error", `the hook was started with bad arguments (${parsed.message})`);
  logPath = parsed.value.log;
  let payload: unknown;
  try {
    payload = JSON.parse(deps.stdin);
  } catch {
    return refuse("error", "FreeHand sent the hook an event that is not JSON");
  }
  const event = payload as { command?: unknown; cwd?: unknown } | null;
  if (event === null || typeof event !== "object" || typeof event.command !== "string")
    return refuse("error", "FreeHand's event has no string `command` field");
  command = event.command;
  const cwd =
    typeof event.cwd === "string" && event.cwd.startsWith("/") ? event.cwd : parsed.value.cwd;
  const home = parsed.value.home ?? deps.env.HOME;
  const vars: Record<string, string> = {};
  if (deps.env.TMPDIR) vars.TMPDIR = deps.env.TMPDIR;
  let decision: PolicyDecision;
  try {
    decision = evaluateCommand(command, {
      cwd,
      ...(home !== undefined ? { home } : {}),
      allowedDirs: [...new Set([...parsed.value.allow, ...deps.tmpdirs])],
      vars,
      confineWrites: parsed.value.policy.writes === "confine",
      denyNetwork: parsed.value.policy.network === "deny",
    });
  } catch (error) {
    return refuse(
      "error",
      `the policy could not evaluate the command (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return decision.allowed ? { code: 0, stderr: "" } : refuse(decision.rule, decision.reason);
}

/** Real appender for `runPolicyHook`. */
export const appendRefusalLine = (path: string, line: string): void =>
  appendFileSync(path, line, { mode: 0o600 }); // pelegate-protocol: owner-only file mode

/** POSIX single-quoted shell word. */
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The shell command line FreeHand runs as the hook (FreeHand starts it with `shell=True`). */
export function policyHookCommand(input: {
  nodePath: string;
  nodeArgs?: readonly string[];
  mainPath: string;
  cwd: string;
  allow: readonly string[];
  home?: string;
  log: string;
  policy: FreehandPolicySwitches;
}): string {
  const parts = [
    input.nodePath,
    ...(input.nodeArgs ?? []),
    input.mainPath,
    FREEHAND_POLICY_COMMAND,
    "--cwd",
    input.cwd,
    ...input.allow.flatMap((d) => ["--allow", d]),
    ...(input.home !== undefined ? ["--home", input.home] : []),
    "--log",
    input.log,
    "--network",
    input.policy.network,
    "--writes",
    input.policy.writes,
  ];
  return parts.map(shellQuote).join(" ");
}

/**
 * Reads the refusals logged since the last call and returns the one-paragraph note the owner's result
 * gets, or undefined when there are none.
 */
export function createRefusalReader(logPath: string): () => string | undefined {
  let consumed = 0;
  return () => {
    if (!existsSync(logPath)) return undefined;
    const text = readFileSync(logPath, "utf8");
    const fresh = text.slice(consumed);
    consumed = text.length;
    const entries: { rule: string; reason: string; command: string }[] = [];
    for (const line of fresh.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const e = JSON.parse(line) as { rule?: string; reason?: string; command?: string };
        entries.push({
          rule: String(e.rule ?? "?"),
          reason: String(e.reason ?? ""),
          command: String(e.command ?? ""),
        });
      } catch {
        entries.push({ rule: "?", reason: "unreadable log line", command: "" });
      }
    }
    if (entries.length === 0) return undefined;
    const shown = entries.slice(0, NOTE_ENTRIES).map((e) => {
      const one = `[${e.rule}] ${e.command.replace(/\s+/g, " ")}`;
      return one.length > NOTE_ENTRY_CHARS ? `${one.slice(0, NOTE_ENTRY_CHARS)}...` : one;
    });
    const more = entries.length > NOTE_ENTRIES ? `; and ${entries.length - NOTE_ENTRIES} more` : "";
    return `[pelegate policy: ${entries.length} command${entries.length === 1 ? " was" : "s were"} refused during this assignment and did not run: ${shown.join("; ")}${more}. Set freehandPolicy in the agent definition to change what is allowed.]`;
  };
}
