// Operation tracing without per-call-site instrumentation: wrap the operation once in `traced`.

import type { TraceServiceOp, TraceSink, TraceSpan } from "../../ports/trace.ts";
import { isAbortError } from "./abort.ts";
import type { CommonDeps } from "./deps.ts";

const NO_SPAN: TraceSpan = Object.freeze({
  add() {},
  sent() {},
  answered() {},
  end() {},
});

/** Records nothing. Every operation gets the same span, so tracing that is off allocates nothing. */
export const NO_TRACE: TraceSink = Object.freeze({ start: () => NO_SPAN });

export interface TracedOptions {
  /** Agent label the operation concerns. It never reaches the sink: a trace holds ids and codes only. */
  label?: string;
}

type SourceOf<Op> = Op extends `${infer Source}.${string}` ? Source : never;
type NameOf<Op, Source extends string> = Op extends `${Source}.${infer Name}` ? Name : never;

/** `from[key]`, or undefined when reading it throws. */
function read(from: unknown, key: string): unknown {
  try {
    return (from as Record<string, unknown> | null | undefined)?.[key];
  } catch {
    return undefined;
  }
}

const asCode = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** An HcError's kind, else a string `code`. Never the message, which can quote a path or a file. */
function codeOf(error: unknown): string | undefined {
  const kind = read(error, "name") === "HcError" ? asCode(read(error, "kind")) : undefined;
  return kind ?? asCode(read(error, "code"));
}

function wasAborted(error: unknown): boolean {
  try {
    return isAbortError(error);
  } catch {
    return false;
  }
}

/** `span`, except that a method that throws, against the port's contract, does nothing. */
function guarded(span: TraceSpan): TraceSpan {
  if (span === NO_SPAN) return span;
  const quietly = (report: () => void) => {
    try {
      report();
    } catch {
      // Tracing is best-effort; the operation's own result matters more.
    }
  };
  return {
    add: (facts) => quietly(() => span.add(facts)),
    sent: (connection) => quietly(() => span.sent(connection)),
    answered: () => quietly(() => span.answered()),
    end: (outcome, code) => quietly(() => span.end(outcome, code)),
  };
}

function startSpan(trace: TraceSink, op: TraceServiceOp): TraceSpan {
  try {
    return guarded(trace.start(op));
  } catch {
    return NO_SPAN;
  }
}

/**
 * Runs `fn` inside a span named `<source>.<op>`; a pair that `TraceServiceOp` does not list fails the
 * typecheck. `fn` gets the span, to add ids that it learns. The span ends as `ok`, `error` (a throw,
 * or a returned `{ ok: false }` Outcome) or `aborted` (an AbortError, or an hc error or Outcome of
 * that kind), with the error's code and nothing else of it. Throws are re-thrown unchanged. A throwing
 * sink never breaks the operation.
 */
export async function traced<Source extends SourceOf<TraceServiceOp>, T>(
  deps: Pick<CommonDeps, "trace">,
  source: Source,
  op: NameOf<TraceServiceOp, Source>,
  fn: (span: TraceSpan) => T | Promise<T>,
  _options: TracedOptions = {},
): Promise<T> {
  const span = startSpan(deps.trace, `${source}.${op}` as TraceServiceOp);
  let value: T;
  try {
    value = await fn(span);
  } catch (error) {
    span.end(wasAborted(error) ? "aborted" : "error", codeOf(error));
    throw error;
  }
  if (read(value, "ok") === false) {
    const code = asCode(read(read(value, "error"), "code"));
    span.end(code === "aborted" ? "aborted" : "error", code);
  } else span.end("ok");
  return value;
}
