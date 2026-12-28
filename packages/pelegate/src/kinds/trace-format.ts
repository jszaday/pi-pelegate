// The trace files on disk (docs/design-trace.md, sections 3 to 5): JSON lines, their manifest and their
// names. Pure, and loads no typebox, which the hooks must not load.
//
// Decisions:
// - Writing and reading use the same field tables, so a value that one side refuses never passes the
//   other. Nothing is copied that a table does not name, and every value is a number, a UUID, a hash or
//   a word from a closed list: no text of a user, a path or an error message can enter or leave a file.
// - A bad optional field is dropped. A bad required field makes its line unusable: the encoder returns
//   undefined, and the reader counts the line as skipped (or refuses the file, if it is the head).
// - No encoder, reader or file name function throws, whatever it is given: the recorder must not disturb
//   the operation it records. `preferTraceLine` takes only lines that the reader has returned.

import type {
  TraceClockLine,
  TraceClockRecord,
  TraceFileId,
  TraceFileRead,
  TraceGap,
  TraceHead,
  TraceHeadRecord,
  TraceManifest,
  TraceManifestProcess,
  TraceManifestRead,
  TraceManifestRecord,
  TraceOpenLine,
  TraceOutcome,
  TraceRole,
  TraceSpanLine,
  TraceSpanRecord,
} from "../ports/trace.ts";
import { SHA256_PATTERN, UUID_BODY, UUID_PATTERN } from "./patterns.ts";
import { TRACE_CODES, TRACE_OPS } from "./trace-ops.ts";

const VERSION = 1;

type Side = "write" | "read";

/** Returns the value to pass on, or undefined to drop it. */
type Rule = (value: unknown, side: Side) => unknown;

interface Field {
  /** The key on disk. */
  key: string;
  rule: Rule;
  required: boolean;
}

/** One entry for each property of `T`, required exactly where the property is. */
type Fields<T> = {
  readonly [K in Exclude<keyof T, "kind" | "version">]-?: Field & {
    required: {} extends Pick<T, K> ? false : true;
  };
};

const must = (key: string, rule: Rule) => ({ key, rule, required: true }) as const;
const may = (key: string, rule: Rule) => ({ key, rule, required: false }) as const;

// ---- Rules ----

const count: Rule = (value) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? value : undefined;

const positive: Rule = (value) =>
  Number.isSafeInteger(value) && (value as number) > 0 ? value : undefined;

const matching =
  (pattern: RegExp): Rule =>
  (value) =>
    typeof value === "string" && pattern.test(value) ? value : undefined;

const uuid = matching(new RegExp(UUID_PATTERN));
const hash = matching(new RegExp(SHA256_PATTERN));

const oneOf =
  (table: Readonly<Record<string, unknown>>): Rule =>
  (value) =>
    // Own keys only: `constructor` is in every object.
    typeof value === "string" && Object.hasOwn(table, value) ? value : undefined;

const op = oneOf(TRACE_OPS);
const outcome = oneOf({ ok: true, error: true, aborted: true } satisfies Record<
  TraceOutcome,
  true
>);
const role = oneOf({
  owner: true,
  child: true,
  hook: true,
  command: true,
} satisfies Record<TraceRole, true>);

const knownCode = oneOf(TRACE_CODES);
/** A code that is present is never dropped: that something failed in an unlisted way is a fact. */
const code: Rule = (value, side) =>
  value === undefined ? undefined : (knownCode(value, side) ?? "other");

const LOCAL_TERMINAL = /^t(0|[1-9]\d*)$/;
const REMOTE_TERMINAL = /^[^]+\/t\d+$/;

const terminal: Rule = (value) => {
  if (typeof value !== "string") return undefined;
  if (value === "remote" || REMOTE_TERMINAL.test(value)) return "remote";
  const digits = LOCAL_TERMINAL.exec(value)?.[1];
  return digits !== undefined && Number.isSafeInteger(Number(digits)) ? value : undefined;
};

/** The usable items of a list. Anything that is no list is bad, so that it never reads as an empty one. */
const list =
  (item: Rule): Rule =>
  (value, side) => {
    try {
      if (!Array.isArray(value)) return undefined;
      const items: unknown[] = [];
      for (const entry of value) {
        const kept = item(entry, side);
        if (kept !== undefined) items.push(kept);
      }
      return items;
    } catch {
      return undefined; // a revoked proxy, for one, throws when it is looked at
    }
  };

// ---- Fields ----

function get(source: object, name: string): unknown {
  try {
    return (source as Record<string, unknown>)[name];
  } catch {
    return undefined; // a getter that throws has no usable value
  }
}

/** Copies the listed fields from names to keys (write) or from keys to names (read). */
function convert(
  fields: Readonly<Record<string, Field>>,
  source: unknown,
  side: Side,
): Record<string, unknown> | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const result: Record<string, unknown> = {};
  for (const [name, { key, rule, required }] of Object.entries(fields)) {
    const value = rule(get(source, side === "write" ? name : key), side);
    if (value !== undefined) result[side === "write" ? key : name] = value;
    else if (required) return undefined;
  }
  return result;
}

const OPEN = {
  id: must("id", count),
  op: must("op", op),
  startUs: must("t", count),
  run: may("run", uuid),
  request: may("req", uuid),
  record: may("rec", uuid),
  terminal: may("term", terminal),
  connection: may("conn", count),
  sentUs: may("sent", count),
} satisfies Fields<TraceOpenLine>;

const SPAN = {
  ...OPEN,
  durationUs: must("d", count),
  outcome: must("out", outcome),
  code: may("code", code),
  lateUs: may("late", count),
} satisfies Fields<TraceSpanLine> & Record<keyof TraceSpanRecord, Field>;

const HC_ONLY = ["connection", "sentUs", "lateUs"] as const;

function operation(
  fields: typeof OPEN | typeof SPAN,
  source: unknown,
  side: Side,
): Record<string, unknown> | undefined {
  const result = convert(fields, source, side);
  if (result && TRACE_OPS[result.op as keyof typeof TRACE_OPS] !== "hc")
    for (const name of HC_ONLY) delete result[side === "write" ? SPAN[name].key : name];
  return result;
}

/** An entry of the head's list. On disk it needs no kind; the reader returns it as an open line. */
const openEntry: Rule = (value, side) => {
  const entry = operation(OPEN, value, side);
  return entry && side === "read" ? { kind: "open", ...entry } : entry;
};

const PROCESS = {
  startMs: must("start", count),
  pid: must("pid", positive),
  process: must("proc", uuid),
};

const HEAD = {
  ...PROCESS,
  role: must("role", role),
  startUs: must("t", count),
  run: may("run", uuid),
  depth: may("depth", count),
  terminal: may("term", terminal),
  hostHash: may("host", hash),
  bootHash: may("boot", hash),
  open: must("open", list(openEntry)),
  lost: must("lost", count),
} satisfies Fields<TraceHead>;

const CLOCK = {
  monotonicUs: must("t", count),
  wallMs: must("wall", count),
  tickLateUs: must("tick", count),
  lost: must("lost", count),
} satisfies Fields<TraceClockLine>;

const GAP = {
  from: must("from", positive),
  to: must("to", positive),
} satisfies Fields<TraceGap>;

const gap: Rule = (value, side) => {
  const result = convert(GAP, value, side);
  return result && (result.from as number) <= (result.to as number) ? result : undefined;
};

const MANIFEST_PROCESS = {
  ...PROCESS,
  files: must("files", list(positive)),
  vanished: must("vanished", list(positive)),
  gaps: must("gaps", list(gap)),
} satisfies Fields<TraceManifestProcess>;

const MANIFEST = {
  keptMs: must("kept", count),
  processes: must(
    "procs",
    list((value, side) => convert(MANIFEST_PROCESS, value, side)),
  ),
} satisfies Fields<TraceManifest>;

// ---- Writing ----

const line = (
  prefix: Readonly<Record<string, unknown>>,
  fields: Record<string, unknown> | undefined,
): string | undefined => (fields ? `${JSON.stringify({ ...prefix, ...fields })}\n` : undefined);

/** The first line of a file, with its line break; undefined when a required field is bad. */
export function encodeHead(head: TraceHeadRecord): string | undefined {
  return line({ k: "head", v: VERSION }, convert(HEAD, head, "write"));
}

/** The line of an ended operation; undefined when it has not ended or a required field is bad. */
export function encodeSpan(span: TraceSpanRecord): string | undefined {
  return line({ k: "span" }, operation(SPAN, span, "write"));
}

/** The line of an operation that has not ended; undefined when a required field is bad. */
export function encodeOpen(span: TraceSpanRecord): string | undefined {
  return line({ k: "open" }, operation(OPEN, span, "write"));
}

export function encodeClock(clock: TraceClockRecord): string | undefined {
  return line({ k: "clock" }, convert(CLOCK, clock, "write"));
}

/** The whole text of a manifest. */
export function encodeManifest(manifest: TraceManifestRecord): string | undefined {
  return line({ k: "manifest", v: VERSION }, convert(MANIFEST, manifest, "write"));
}

// ---- Reading ----

function parse(text: unknown): object | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined; // torn, not JSON, or nested too deeply for the parser
  }
}

/** Reads a line that carries the format version, or says why it cannot be used. */
function versioned(
  kind: "head" | "manifest",
  fields: Readonly<Record<string, Field>>,
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: "version" | "invalid" } {
  const source = parse(text);
  if (!source || get(source, "k") !== kind) return { ok: false, reason: "invalid" };
  const version = get(source, "v");
  if (version !== VERSION)
    return { ok: false, reason: Number.isSafeInteger(version) ? "version" : "invalid" };
  const value = convert(fields, source, "read");
  return value
    ? { ok: true, value: { kind, version, ...value } }
    : { ok: false, reason: "invalid" };
}

/**
 * Which of two lines of the same operation counts, `next` being the one written later: one with
 * `lateUs`, then an ended one, then the last open one. Also for a line repeated in another file.
 */
export function preferTraceLine<T extends TraceSpanLine | TraceOpenLine>(previous: T, next: T): T {
  if (previous.kind === "open") return next;
  if (next.kind === "open") return previous;
  return previous.lateUs !== undefined && next.lateUs === undefined ? previous : next;
}

/** Reads the text of one trace file. Text beyond a size limit is cut by the caller. Empty lines are normal: a writer starts one after a short write. */
export function readTraceFile(text: string): TraceFileRead {
  const lines =
    typeof text === "string" ? text.split("\n").filter((entry) => entry.trim() !== "") : [];
  const first = versioned("head", HEAD, lines[0] ?? "");
  if (!first.ok) return first;
  const head = first.value as unknown as TraceHead;
  const operations = new Map<number, TraceSpanLine | TraceOpenLine>();
  const add = (entry: TraceSpanLine | TraceOpenLine) => {
    const previous = operations.get(entry.id);
    operations.set(entry.id, previous ? preferTraceLine(previous, entry) : entry);
  };
  head.open.forEach(add);
  const clocks: TraceClockLine[] = [];
  let skipped = 0;
  for (const entry of lines.slice(1)) {
    const source = parse(entry);
    const kind = source && get(source, "k");
    const value =
      kind === "span"
        ? operation(SPAN, source, "read")
        : kind === "open"
          ? operation(OPEN, source, "read")
          : kind === "clock"
            ? convert(CLOCK, source, "read")
            : undefined;
    if (!value) skipped += 1;
    else if (kind === "clock") clocks.push({ kind, ...value } as TraceClockLine);
    else add({ kind, ...value } as TraceSpanLine | TraceOpenLine);
  }
  return { ok: true, file: { head, operations: [...operations.values()], clocks, skipped } };
}

export function readTraceManifest(text: string): TraceManifestRead {
  const result = versioned("manifest", MANIFEST, text);
  if (!result.ok) return result;
  const { kind: _, ...manifest } = result.value;
  return { ok: true, manifest: manifest as unknown as TraceManifest };
}

// ---- File names ----

const NUMBER = String.raw`0|[1-9]\d*`;
const FILE_NAME = new RegExp(
  `^(?<start>${NUMBER})-(?<pid>${NUMBER})-(?<proc>${UUID_BODY})-(?<number>${NUMBER})\\.jsonl$`,
);
const FILE_ID = { ...PROCESS, number: must("number", positive) } satisfies Fields<TraceFileId>;

/** `<process start>-<pid>-<random part>-<number>.jsonl`; undefined when a part is bad. */
export function traceFileName(id: TraceFileId): string | undefined {
  const parts = convert(FILE_ID, id, "write");
  return parts && `${parts.start}-${parts.pid}-${parts.proc}-${parts.number}.jsonl`;
}

/** The parts of a trace file's name; undefined for every name that `traceFileName` does not build. */
export function parseTraceFileName(name: string): TraceFileId | undefined {
  const groups = typeof name === "string" ? FILE_NAME.exec(name)?.groups : undefined;
  if (!groups) return undefined;
  const { start, pid, proc, number } = groups;
  return convert(
    FILE_ID,
    { start: Number(start), pid: Number(pid), proc, number: Number(number) },
    "read",
  ) as TraceFileId | undefined;
}
