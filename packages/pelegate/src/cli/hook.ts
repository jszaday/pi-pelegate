// Pure helpers for the Claude Code hook integration: the hook's stdin payload and the settings
// JSON that registers `pelegate hook rewake`. No I/O; `main.ts` reads stdin and prints the result.

import type { HcBackend } from "../ports/hc.ts";
import { EXIT_OK, EXIT_REWAKE } from "./run.ts";

/** The hook timeout, in seconds, written into the settings; `DEFAULT_REWAKE_TIMEOUT_MS` stays under it. */
export const HOOK_TIMEOUT_SECONDS = 3600; // pelegate-protocol: Claude Code hook `timeout` is in seconds

export interface HookInput {
  sessionId?: string;
  /** SessionStart's `source`: startup, resume, clear or compact. Absent for Stop. */
  source?: string;
  /** Stop's `last_assistant_message`: the final text of the turn that just ended. */
  lastAssistantMessage?: string;
  /** UserPromptSubmit's `prompt`: what entered the conversation. */
  prompt?: string;
  /** Stop's `transcript_path`. */
  transcriptPath?: string;
  /** Stop's `stop_hook_active`: true when Claude is already continuing because a Stop hook asked it to. */
  stopHookActive?: boolean;
}

/** Reads the fields of `HookInput` from the JSON Claude Code writes to a hook's stdin; anything else is ignored. */
export function parseHookInput(raw: string): HookInput {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null) return {};
  const fields = value as Record<string, unknown>;
  const { session_id: id, source, prompt } = fields;
  const message = fields.last_assistant_message;
  const transcript = fields.transcript_path;
  return {
    ...(typeof id === "string" && id !== "" ? { sessionId: id } : {}),
    ...(typeof source === "string" ? { source } : {}),
    ...(typeof prompt === "string" ? { prompt } : {}),
    ...(typeof message === "string" ? { lastAssistantMessage: message } : {}),
    ...(typeof transcript === "string" && transcript !== "" ? { transcriptPath: transcript } : {}),
    ...(typeof fields.stop_hook_active === "boolean"
      ? { stopHookActive: fields.stop_hook_active }
      : {}),
  };
}

/** POSIX single-quoting: hook commands run through a shell, and paths may hold spaces. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Set on an owner's `hook rewake` by a registration that also has the two turn hooks. */
export const TURN_HOOKS_ENV = "PELEGATE_TURN_HOOKS";

/** A delegated child's counterpart, which only its launch sets (`CHILD_HOOK_ENV`). */
export const CHILD_TURN_HOOKS_ENV = "PELEGATE_CHILD_TURN_HOOKS";

/** Set on a child's `hook rewake`: see `watchGate`. */
export const WATCH_BACKSTOP_ENV = "PELEGATE_WATCH_BACKSTOP_MS";

/** The shell expansion of the variable that marks a delegated child's processes. */
const PELEGATE_CHILD_REF = "${PELEGATE_CHILD:-}";

/** The timeout of the two hooks a turn waits for, which only write a mark in the usual case. */
const TURN_HOOK_TIMEOUT_SECONDS = 30; // pelegate-protocol: Claude Code hook `timeout` is in seconds

/**
 * The settings object that arms `hook rewake` on SessionStart and Stop, and registers `hook prompt`
 * and `hook stop`, by which a delivered text is confirmed. Absolute paths mean the hooks do not
 * depend on the PATH Claude Code gives them (it has no `node`).
 */
export function hookSettings(paths: { nodePath: string; mainPath: string }): object {
  const base = `${shellQuote(paths.nodePath)} ${shellQuote(paths.mainPath)} hook`;
  const rewake = {
    type: "command",
    command: `${TURN_HOOKS_ENV}=1 ${base} rewake`,
    asyncRewake: true,
    timeout: HOOK_TIMEOUT_SECONDS,
  };
  // A delegated child gets its own two hooks from its launch, so these stay out of its way: a child
  // also reads the user's settings, and a second `hook stop` would report the turn twice.
  const turn = (name: "prompt" | "stop") => ({
    type: "command",
    command: `[ -n "${PELEGATE_CHILD_REF}" ] || ${base} ${name}`,
    timeout: TURN_HOOK_TIMEOUT_SECONDS,
  });
  return {
    hooks: {
      SessionStart: [{ hooks: [rewake] }],
      UserPromptSubmit: [{ hooks: [turn("prompt")] }],
      Stop: [{ hooks: [turn("stop"), rewake] }],
    },
  };
}

export type PeerHc = Pick<HcBackend, "get" | "list" | "label" | "serverStatus">;

/**
 * The hc handle `hook rewake` gives the peer service: label removals become no-ops, so the
 * `pelegate.peer*` labels stay on the terminal after the watch exits. Between one watch ending
 * and the next re-arm a sender can then still resolve this session, and its message waits in the
 * inbox for the next arm (at-least-once) instead of failing with `not_found`. This is safe because
 * `PeerServiceImpl.list` reads live terminals only (see `#unlabel` in services/peers.ts), so the
 * label of a finished terminal is ignored; `/clear` is covered because the new session id's arm
 * relabels the terminal. Plain `watch` keeps the service's own unlabel.
 */
export function keepPeerLabels(hc: PeerHc): PeerHc {
  return {
    get: (terminal, signal) => hc.get(terminal, signal),
    list: (params, signal) => hc.list(params, signal),
    serverStatus: (signal) => hc.serverStatus(signal),
    async label(terminal, labels, signal) {
      if (Object.values(labels).every((value) => value === "")) {
        const live = await hc.get(terminal, signal);
        if (live !== undefined) return live;
      }
      return hc.label(terminal, labels, signal);
    },
  };
}

/** True for `hook rewake ...` argv (after node and the script), including one that fails to parse. */
export function isRewakeInvocation(argv: readonly string[]): boolean {
  return argv[0] === "hook" && argv[1] === "rewake";
}

/**
 * The first line of every delivered wake, for an owner and for a child alike (a child's first
 * assignment arrives the same way). Claude Code renders an asyncRewake hook's exit 2 as a "Stop
 * hook blocking error" and offers no neutral channel for waking an idle session (only exit 2 is
 * documented to wake it), so this line tells the reader the text below is a message, not a failure.
 */
export const WAKE_NOTICE = wakeNotice();

/** `WAKE_NOTICE`, naming the delivery id of a child's text, so it gains no line of its own. */
export function wakeNotice(id?: string): string {
  return `pelegate: delivered message ${id === undefined ? "" : `${id} `}follows; this is not an error.`;
}

/** The two stderr sinks `hook rewake` writes to, for an owner and a child alike: `err` for everything but the delivered text, `deliver` for that text. */
export interface RewakeIo {
  err(text: string): void;
  /**
   * `noticed`: the text starts with its own notice line, so `WAKE_NOTICE` is not added. `written`
   * runs once the text is out on a delivery; a hook killed before that keeps the text.
   */
  deliver(text: string, noticed?: boolean, written?: () => void): void;
}

/**
 * Runs `hook rewake` so that it exits 2 only on a delivery and 0 for everything else: Claude Code
 * treats any other nonzero code as a hook failure. A thrown error (a lock that cannot be verified,
 * an unreadable inbox, a bad session id) becomes one stderr line with cause and action; usage and
 * configuration codes from `run` map to 0 because their message is already printed. `run` writes
 * warnings, log lines and alerts through `err`, which passes them on as they happen (a hook killed
 * during its wait still shows them), and the delivered text through `deliver`, which holds it back
 * until the exit code is known: a delivery (2) is led by `WAKE_NOTICE`, unless the text carries its
 * own notice, and the text follows unchanged; any other outcome prints it as it is.
 */
export async function rewakeExit(
  run: (io: RewakeIo) => Promise<number>,
  err: (text: string) => void,
  /** Resolves once what was given to `err` has left the process. */
  drain: () => Promise<void> = async () => {},
): Promise<number> {
  const held: { text: string; written?: () => void }[] = [];
  let noticed = false;
  const flush = async (code: number): Promise<number> => {
    const texts = held.splice(0);
    if (code === EXIT_REWAKE && texts.length > 0 && !noticed) err(WAKE_NOTICE);
    for (const { text } of texts) err(text);
    if (code !== EXIT_REWAKE) return code;
    await drain();
    for (const { written } of texts) {
      try {
        written?.();
      } catch (error) {
        err(
          `pelegate hook: could not remove a delivered message: ${error instanceof Error ? error.message : String(error)} Action: none needed unless it appears again; then ignore the repeat.`,
        );
      }
    }
    return code;
  };
  try {
    return await flush(
      (await run({
        err,
        deliver: (text, own, written) => {
          noticed ||= own === true;
          held.push({ text, ...(written ? { written } : {}) });
        },
      })) === EXIT_REWAKE
        ? EXIT_REWAKE
        : EXIT_OK,
    );
  } catch (error) {
    await flush(EXIT_OK);
    const cause = (error instanceof Error ? error.message : String(error)).replaceAll("\n", " ");
    err(
      `pelegate hook: ${cause}${cause.includes("Action:") ? "" : " Action: fix the cause above; the hook re-arms on the next Stop or SessionStart."}`,
    );
    return EXIT_OK;
  }
}

/** True for `hook prompt` argv (after node and the script). */
export function isPromptInvocation(argv: readonly string[]): boolean {
  return argv[0] === "hook" && argv[1] === "prompt";
}

/**
 * Runs `hook prompt` so that it always exits 0: on UserPromptSubmit, exit 2 would block the prompt.
 * A thrown error becomes one stderr line with cause and action.
 */
export async function promptExit(
  run: () => Promise<number>,
  err: (text: string) => void,
): Promise<number> {
  try {
    await run();
  } catch (error) {
    const cause = (error instanceof Error ? error.message : String(error)).replaceAll("\n", " ");
    err(
      `pelegate hook prompt: ${cause}${cause.includes("Action:") ? "" : " Action: fix the cause above; a delivered message may be repeated until this hook runs."}`,
    );
  }
  return EXIT_OK;
}

/** True for `hook stop` argv (after node and the script). */
export function isStopInvocation(argv: readonly string[]): boolean {
  return argv[0] === "hook" && argv[1] === "stop";
}

/**
 * Runs `hook stop` so that it always exits 0: Claude Code treats any other nonzero code as a hook
 * failure, and a child's hook blocks the stop only to deliver queued injections (by printing the decision, not by its exit code). A thrown error becomes one stderr line with cause
 * and action.
 */
export async function stopExit(
  run: () => Promise<number>,
  err: (text: string) => void,
): Promise<number> {
  try {
    await run();
  } catch (error) {
    const cause = (error instanceof Error ? error.message : String(error)).replaceAll("\n", " ");
    err(
      `pelegate hook stop: ${cause}${cause.includes("Action:") ? "" : " Action: the owner did not see this turn finish; check that the agent's mailbox directory exists and is writable, then ask the owner to steer or re-ask."}`,
    );
  }
  return EXIT_OK;
}

/** Collects a byte stream as UTF-8 text; a multibyte character split across chunks stays whole. */
export async function collectText(chunks: AsyncIterable<Uint8Array | string>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of chunks)
    text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}
