// Operation tracing without per-call-site instrumentation: wrap the operation once in `traced`.

import type { LogFields } from "../../ports/runtime.ts";
import { isAbortError } from "./abort.ts";
import type { CommonDeps } from "./deps.ts";

export interface TracedOptions {
  /** Agent label the operation concerns. */
  label?: string;
  fields?: LogFields;
}

type TraceOutcome = "ok" | "error" | "aborted";

function failedOutcome(value: unknown): { code?: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as { ok?: unknown; error?: { code?: unknown } };
  if (v.ok !== false) return undefined;
  return { code: typeof v.error?.code === "string" ? v.error.code : undefined };
}

/**
 * Runs `fn` between a `start` and an `end` TraceEvent. The end event's outcome is `ok`, `error`
 * (a throw, or a returned `{ ok: false }` Outcome whose code is added to the fields) or `aborted`
 * (an AbortError or an hc error of kind `aborted`). Throws are re-thrown unchanged. A throwing
 * sink never breaks the operation.
 */
export async function traced<T>(
  deps: Pick<CommonDeps, "clock" | "trace">,
  source: string,
  op: string,
  fn: () => T | Promise<T>,
  options: TracedOptions = {},
): Promise<T> {
  const base = { source, op, ...(options.label === undefined ? {} : { label: options.label }) };
  const emit = (event: Parameters<CommonDeps["trace"]["emit"]>[0]) => {
    try {
      deps.trace.emit(event);
    } catch {
      // Tracing is best-effort; the operation's own result matters more.
    }
  };
  const startedAt = deps.clock.now();
  emit({
    at: startedAt,
    ...base,
    phase: "start",
    ...(options.fields === undefined ? {} : { fields: options.fields }),
  });
  const end = (outcome: TraceOutcome, extra?: LogFields) => {
    const at = deps.clock.now();
    const fields = { ...options.fields, ...extra };
    emit({
      at,
      ...base,
      phase: "end",
      outcome,
      durationMs: at - startedAt,
      ...(Object.keys(fields).length === 0 ? {} : { fields }),
    });
  };
  let value: T;
  try {
    value = await fn();
  } catch (error) {
    end(isAbortError(error) ? "aborted" : "error", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  const failed = failedOutcome(value);
  if (failed) end(failed.code === "aborted" ? "aborted" : "error", { code: failed.code });
  else end("ok");
  return value;
}
