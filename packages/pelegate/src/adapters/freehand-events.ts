// The `freehand -p --json` event stream (FreeHand docs/usage.md, "Headless runs"): one JSON object per
// line, `session` first, `result` last. Pure parsing and the mapping from a finished run to what the
// child runtime calls a settle. The `--json` schema is versioned by FreeHand (`session.schema`); a
// parser that does not know the version still reads the fields it knows and says so once.

import type { SettledInfo } from "../ports/runtime.ts";
import type { UsageTotals } from "../ports/records.ts";

/** The `--json` schema this parser was written against. */
export const FREEHAND_JSON_SCHEMA = 1; // pelegate-protocol: FreeHand's documented `--json` schema version

/** FreeHand's exit status for a run the user interrupted (docs/usage.md). */
export const FREEHAND_EXIT_INTERRUPTED = 130; // pelegate-protocol: FreeHand's documented exit status for an interrupted run
/** FreeHand's exit status for a run that could not start (no credentials, no task). */
export const FREEHAND_EXIT_NOT_STARTED = 2; // pelegate-protocol: FreeHand's documented exit status for a run that could not start

export interface FreehandUsage {
  model_calls?: number;
  tool_calls?: number;
  input_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
}

export type FreehandEvent =
  | { type: "session"; id: string; schema?: number; resumed?: boolean }
  | { type: "result"; status: string; summary?: string; model?: string; usage?: FreehandUsage }
  | { type: "tool_start"; name?: string }
  | { type: "tool_end"; name?: string }
  | { type: "model_call" }
  | { type: "other"; name: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** One stdout line, or `undefined` when it is not a JSON object with a string `type` (malformed). */
export function parseFreehandLine(line: string): FreehandEvent | undefined {
  const trimmed = line.trim();
  if (trimmed === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const type = str(value.type);
  if (type === undefined) return undefined;
  switch (type) {
    case "session": {
      const id = str(value.id);
      if (id === undefined) return undefined;
      const schema = num(value.schema);
      return {
        type,
        id,
        ...(schema !== undefined ? { schema } : {}),
        ...(typeof value.resumed === "boolean" ? { resumed: value.resumed } : {}),
      };
    }
    case "result": {
      const status = str(value.status);
      if (status === undefined) return undefined;
      const summary = str(value.summary);
      const model = str(value.model);
      const usage = isObject(value.usage) ? (value.usage as FreehandUsage) : undefined;
      return {
        type,
        status,
        ...(summary !== undefined ? { summary } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    case "tool_start":
    case "tool_end": {
      const name = str(value.name);
      return { type, ...(name !== undefined ? { name } : {}) };
    }
    case "model_call":
      return { type };
    default:
      return { type: "other", name: type };
  }
}

/** What one `freehand` process did, as the driver observed it. */
export interface FreehandRunOutcome {
  /** Exit code; null when a signal ended it or it never started. */
  code: number | null;
  signal: string | null;
  /** Why it could not be spawned (ENOENT, EACCES), when it could not. */
  spawnError?: string;
  /** The last bytes of stderr, which carries FreeHand's own diagnostics. */
  stderrTail: string;
  /** The `result` event, when one arrived. */
  result?: Extract<FreehandEvent, { type: "result" }>;
  /** stdout lines that were not a JSON event. */
  malformedLines: number;
  /** `tool_start` events seen in this run. */
  toolStarts: number;
}

/** Statuses of a `result` event that mean the run did its job (docs/usage.md; `done` headless). */
const OK_STATUSES = new Set(["done", "replied"]);

/**
 * The settle the child runtime should see for a finished run. `aborted` is true for an interrupted
 * run (exit 130, or a SIGINT death) so the runtime treats it as the owner's interrupt. A run that
 * ended without a usable `result` is an error with its cause and the action; the owner is told
 * through the result record instead of the request hanging.
 */
export function settledFromOutcome(outcome: FreehandRunOutcome): SettledInfo {
  if (outcome.spawnError !== undefined)
    return {
      aborted: false,
      error: `FreeHand could not be started: ${outcome.spawnError}. Action: install FreeHand or set launch.freehandCommand to its absolute path, then delegate again.`,
    };
  if (outcome.code === FREEHAND_EXIT_INTERRUPTED || outcome.signal === "SIGINT")
    return { aborted: true };
  const result = outcome.result;
  if (result !== undefined && outcome.code === 0 && OK_STATUSES.has(result.status)) {
    const text = result.summary?.trim() ?? "";
    return text === ""
      ? {
          aborted: false,
          error:
            "FreeHand finished without a reply text. Action: ask the agent again or check its session.",
        }
      : { aborted: false, finalText: result.summary! };
  }
  const tail = outcome.stderrTail.trim();
  if (result !== undefined)
    return {
      aborted: false,
      error: `FreeHand ended with status ${result.status}${result.summary ? `: ${result.summary}` : ""}${outcome.code === 0 ? "" : ` (exit ${outcome.code})`}. Action: read the reason, adjust the request or the FreeHand configuration, and delegate again.`,
    };
  const how =
    outcome.signal !== null
      ? `was ended by signal ${outcome.signal}`
      : outcome.code === FREEHAND_EXIT_NOT_STARTED
        ? "could not start (exit 2: missing credentials or provider settings)"
        : `exited with code ${outcome.code} and printed no result event`;
  return {
    aborted: false,
    error: `FreeHand ${how}.${tail ? ` stderr: ${tail}` : ""} Action: check the FreeHand configuration (FREEHAND_HOME config.json) and the provider endpoint, then delegate again.`,
  };
}

/** Cumulative session usage in pelegate's shape; FreeHand reports its session totals on each `result`. */
export function usageTotals(usage: FreehandUsage | undefined): UsageTotals | undefined {
  if (usage === undefined) return undefined;
  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cached_tokens ?? 0,
    cacheWrite: usage.cache_write_tokens ?? 0,
    cost: usage.cost_usd ?? 0,
  };
}
