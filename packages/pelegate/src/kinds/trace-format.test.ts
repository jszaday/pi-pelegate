import assert from "node:assert/strict";
import test from "node:test";
import { HC_METHODS } from "../backend/hc-methods.ts";
import type {
  TraceClockRecord,
  TraceCode,
  TraceFile,
  TraceFileId,
  TraceHeadRecord,
  TraceMailboxCode,
  TraceManifestRecord,
  TraceOp,
  TraceSpanRecord,
} from "../ports/trace.ts";
import type { MailboxErrorCode } from "../store/mailbox.ts";
import {
  encodeClock,
  encodeHead,
  encodeManifest,
  encodeOpen,
  encodeSpan,
  parseTraceFileName,
  preferTraceLine,
  readTraceFile,
  readTraceManifest,
  traceFileName,
} from "./trace-format.ts";
import { TRACE_CODES, TRACE_OPS } from "./trace-ops.ts";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SHA = "ab".repeat(32);

const SPAN: TraceSpanRecord = {
  id: 7,
  op: "hc.terminal.read",
  startUs: 1000,
  durationUs: 25_000_000,
  outcome: "error",
  code: "timeout",
  run: uuid(1),
  request: uuid(2),
  record: uuid(3),
  terminal: "t7",
  connection: 2,
  sentUs: 40,
  lateUs: 26_000_000,
};
const OPEN: TraceSpanRecord = {
  id: 8,
  op: "hc.terminal.get",
  startUs: 1100,
  run: uuid(1),
  request: uuid(2),
  record: uuid(3),
  terminal: "t8",
  connection: 2,
  sentUs: 50,
};
const HEAD: TraceHeadRecord = {
  startMs: 1_800_000_000_000,
  pid: 4242,
  process: uuid(9),
  role: "child",
  startUs: 900,
  run: uuid(1),
  depth: 1,
  terminal: "t7",
  hostHash: SHA,
  bootHash: SHA,
  open: [OPEN],
  lost: 3,
};
const CLOCK: TraceClockRecord = {
  monotonicUs: 2000,
  wallMs: 1_800_000_000_001,
  tickLateUs: 12,
  lost: 3,
};
const PROCESS = {
  startMs: HEAD.startMs,
  pid: HEAD.pid,
  process: HEAD.process,
  files: [3, 4, 7],
  vanished: [2],
  gaps: [{ from: 5, to: 6 }],
};
const MANIFEST: TraceManifestRecord = { keptMs: 1_800_000_000_002, processes: [PROCESS] };

type Json = Record<string, any>;
const json = (text: string | undefined): Json => JSON.parse(text ?? assert.fail("not encoded"));
const HEAD_LINE = encodeHead({ ...HEAD, open: [] })!;

/** Reads a file of a valid head and these lines; text is taken as it is. */
function read(...lines: (string | Json | undefined)[]): TraceFile {
  const body = lines.map((l) => (typeof l === "string" ? l : `${JSON.stringify(l)}\n`)).join("");
  const result = readTraceFile(HEAD_LINE + body);
  assert.ok(result.ok);
  return result.file;
}
function readHead(head: Json) {
  const result = readTraceFile(JSON.stringify(head));
  assert.ok(result.ok, "the head is usable");
  return result.file.head;
}

/** Text that must not enter or leave a file, wherever it stands. */
const HOSTILE = [
  "acme-prod/t7",
  "jane-laptop",
  "sk-live-4f9aQ2xT81LmZ0",
  "/Users/jane/acme/plan.md",
  "t7\x1b[31m",
  "t7\n",
  "\x9b31m",
  uuid(1).replace("0000-4000", "0000-4ABC"),
  `${uuid(1)}\n`,
  "constructor",
  "__proto__",
];
const BAD_NUMBERS = [1e308, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "7", null];

/** No part of a hostile text is in the value, nor a control character in whatever way JSON writes it. */
function assertClean(value: unknown, context: string) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  for (const word of ["acme", "jane", "sk-live", "Users", "ABC", "constructor", "__proto__", "31m"])
    assert.ok(!text.includes(word), `${context}: ${word} in ${text}`);
  assert.doesNotMatch(text.trimEnd(), /\p{Cc}|[\\]/u, context);
}

// ---- Tables ----

test("table: the operations are exactly the union, with every hc method", () => {
  type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
  const ops: Same<keyof typeof TRACE_OPS, TraceOp> = true;
  const codes: Same<keyof typeof TRACE_CODES, TraceCode> = true;
  const mailbox: Same<TraceMailboxCode, MailboxErrorCode> = true;
  assert.ok(ops && codes && mailbox, "compared by the typecheck");
  assert.deepEqual(
    Object.keys(TRACE_OPS)
      .filter((op) => op.startsWith("hc."))
      .sort(),
    HC_METHODS.map((method) => `hc.${method}`).sort(),
  );
  for (const [op, side] of Object.entries(TRACE_OPS))
    assert.equal(side, op.startsWith("hc.") ? "hc" : "service", op);
});

test("table: every operation and every code survives a round trip", () => {
  for (const op of Object.keys(TRACE_OPS) as TraceOp[])
    assert.equal(read(encodeOpen({ id: 1, op, startUs: 0 })).operations[0]?.op, op);
  for (const code of Object.keys(TRACE_CODES)) {
    const [line] = read(encodeSpan({ ...SPAN, code })).operations;
    assert.equal(line?.kind === "span" && line.code, code);
  }
});

// ---- Round trips ----

test("round trip: head, span, open and clock lines", () => {
  const lines = [
    encodeHead(HEAD),
    encodeSpan(SPAN),
    encodeOpen({ ...OPEN, id: 9 }),
    encodeClock(CLOCK),
  ];
  assert.deepEqual(readTraceFile(lines.join("")), {
    ok: true,
    file: {
      head: { kind: "head", version: 1, ...HEAD, open: [{ kind: "open", ...OPEN }] },
      operations: [
        { kind: "open", ...OPEN },
        { kind: "span", ...SPAN },
        { kind: "open", ...OPEN, id: 9 },
      ],
      clocks: [{ kind: "clock", ...CLOCK }],
      skipped: 0,
    },
  });
});

test("round trip: optional fields stay absent, and zero is kept", () => {
  const span: TraceSpanRecord = { id: 0, op: "peers.gc", startUs: 0, durationUs: 0, outcome: "ok" };
  const line = { k: "span", id: 0, op: "peers.gc", t: 0, d: 0, out: "ok" };
  assert.deepEqual(json(encodeSpan(span)), line);
  assert.deepEqual(read(line).operations, [{ kind: "span", ...span }]);
});

test("round trip: manifest", () => {
  assert.deepEqual(readTraceManifest(encodeManifest(MANIFEST)!), {
    ok: true,
    manifest: { version: 1, ...MANIFEST },
  });
});

test("an open line has no fields of an ended operation, on either side", () => {
  const written = json(encodeOpen(SPAN));
  for (const key of ["d", "out", "code", "late"]) assert.ok(!(key in written), key);
  const [line] = read({ ...json(encodeSpan(SPAN)), k: "open" }).operations;
  for (const name of ["durationUs", "outcome", "code", "lateUs"]) assert.ok(!(name in line!), name);
});

test("a service operation has no connection, on either side", () => {
  const written = json(encodeSpan({ ...SPAN, op: "delegation.delegate" }));
  const [line] = read({ ...json(encodeSpan(SPAN)), op: "delegation.delegate" }).operations;
  for (const key of ["conn", "sent", "late"]) assert.ok(!(key in written), key);
  for (const name of ["connection", "sentUs", "lateUs"]) assert.ok(!(name in line!), name);
});

// ---- Hostile values ----

/** Each line: a valid record, its encoder, and what the reader passes on for a line of that kind. */
const SURFACES: {
  name: string;
  record: Json;
  encode: (record: any) => string | undefined;
  read: (line: Json) => unknown;
}[] = [
  { name: "head", record: HEAD, encode: encodeHead, read: (l) => readTraceFile(JSON.stringify(l)) },
  { name: "span", record: SPAN, encode: encodeSpan, read: (l) => read(l) },
  { name: "open", record: OPEN, encode: encodeOpen, read: (l) => read(l) },
  { name: "clock", record: CLOCK, encode: encodeClock, read: (l) => read(l) },
  {
    name: "manifest",
    record: MANIFEST,
    encode: encodeManifest,
    read: (l) => readTraceManifest(JSON.stringify(l)),
  },
];

const replaced = (items: unknown[], at: number, item: unknown) =>
  items.map((old, i) => (i === at ? item : old));

/** Every copy of `value` in which one property or list item, at any depth, is replaced or added. */
function* variants(value: any, bad: unknown, path = ""): Generator<[string, any]> {
  if (Array.isArray(value)) {
    yield [`${path}[+]`, [...value, bad]];
    for (const [i, item] of value.entries()) {
      yield [`${path}[${i}]`, replaced(value, i, bad)];
      for (const [p, v] of variants(item, bad, `${path}[${i}]`)) yield [p, replaced(value, i, v)];
    }
  } else if (typeof value === "object" && value !== null) {
    for (const key of [...Object.keys(value), "message", "label", "cwd"]) {
      yield [`${path}.${key}`, { ...value, [key]: bad }];
      for (const [p, v] of variants(value[key], bad, `${path}.${key}`))
        yield [p, { ...value, [key]: v }];
    }
  }
}

for (const { name, record, encode, read: readLine } of SURFACES) {
  test(`${name}: hostile text in any place is neither written nor read`, () => {
    const line = json(encode(record));
    for (const text of HOSTILE)
      for (const bad of [text, { text }, [text]]) {
        for (const [path, value] of variants(record, bad))
          assertClean(encode(value) ?? "", `write ${path}`);
        for (const [path, value] of variants(line, bad))
          assertClean(readLine(value), `read ${path}`);
      }
  });

  test(`${name}: only non-negative safe integers are written or read as numbers`, () => {
    const check = (value: unknown, context: string): void => {
      if (typeof value === "number")
        assert.ok(Number.isSafeInteger(value) && value >= 0, `${context}: ${value}`);
      else if (typeof value === "object" && value !== null)
        for (const inner of Object.values(value)) check(inner, context);
    };
    const line = json(encode(record));
    for (const bad of BAD_NUMBERS) {
      for (const [path, value] of variants(record, bad))
        check(JSON.parse(encode(value) ?? "null"), `write ${path}`);
      for (const [path, value] of variants(line, bad)) check(readLine(value), `read ${path}`);
    }
  });
}

test("terminal: another machine becomes remote, anything else is dropped, on both sides", () => {
  const cases: [string, string | undefined][] = [
    ["t0", "t0"],
    ["t7", "t7"],
    ["remote", "remote"],
    ["acme-prod/t7", "remote"],
    ["a/b/t7", "remote"],
    ["/t7", undefined],
    ["jane-laptop", undefined],
    ["acme/t7x", undefined],
    ["T7", undefined],
    ["t07", undefined],
    ["t", undefined],
    ["t99999999999999999999", undefined],
  ];
  const span = json(encodeSpan(SPAN));
  const head = json(encodeHead(HEAD));
  for (const [terminal, expected] of cases) {
    assert.equal(json(encodeSpan({ ...SPAN, terminal })).term, expected, terminal);
    assert.equal(json(encodeOpen({ ...OPEN, terminal })).term, expected, terminal);
    const written = json(encodeHead({ ...HEAD, terminal, open: [{ ...OPEN, terminal }] }));
    assert.equal(written.term, expected, terminal);
    assert.equal(written.open[0].term, expected, terminal);
    assert.equal(read({ ...span, term: terminal }).operations[0]?.terminal, expected, terminal);
    const back = readHead({ ...head, term: terminal, open: [{ ...head.open[0], term: terminal }] });
    assert.equal(back.terminal, expected, terminal);
    assert.equal(back.open[0]?.terminal, expected, terminal);
  }
});

test("code: whatever is not listed becomes other, on both sides", () => {
  const line = json(encodeSpan(SPAN));
  for (const code of [...HOSTILE, "ENOTLISTED", "", 13, null, { code: "EIO" }]) {
    assert.equal(json(encodeSpan({ ...SPAN, code: code as string })).code, "other");
    const [back] = read({ ...line, code }).operations;
    assert.equal(back?.kind === "span" && back.code, "other");
  }
  assert.ok(!("code" in json(encodeSpan({ ...SPAN, code: undefined }))));
});

test("an upper-case UUID is dropped, on both sides", () => {
  const upper = "ABCDEF00-0000-4000-8000-000000000001";
  assert.ok(!("run" in json(encodeSpan({ ...SPAN, run: upper }))));
  const [line] = read({ ...json(encodeSpan(SPAN)), run: upper }).operations;
  assert.ok(line && !("run" in line));
});

test("unknown operation: neither a line nor an entry of the head is written or returned", () => {
  for (const op of ["hc.terminal.send", "constructor", "acme.deploy"] as unknown as TraceOp[]) {
    assert.equal(encodeSpan({ ...SPAN, op }), undefined);
    assert.equal(encodeOpen({ ...OPEN, op }), undefined);
    assert.deepEqual(json(encodeHead({ ...HEAD, open: [{ ...OPEN, op }] })).open, []);
    const file = read({ ...json(encodeSpan(SPAN)), op }, { ...json(encodeOpen(OPEN)), op });
    assert.deepEqual([file.operations, file.skipped], [[], 2]);
    const head = json(encodeHead(HEAD));
    assert.deepEqual(readHead({ ...head, open: [{ ...head.open[0], op }] }).open, []);
  }
});

test("a bad required field gives no line instead of a wrong one", () => {
  assert.equal(encodeSpan(OPEN), undefined, "not ended");
  assert.equal(encodeSpan({ ...SPAN, durationUs: 1e308 }), undefined);
  assert.equal(encodeClock({ ...CLOCK, wallMs: 1e308 }), undefined);
  assert.equal(encodeHead({ ...HEAD, process: "jane-laptop" }), undefined);
  const file = read(
    { ...json(encodeSpan(SPAN)), d: 1e308 },
    { ...json(encodeClock(CLOCK)), t: -1 },
  );
  assert.deepEqual([file.operations, file.clocks, file.skipped], [[], [], 2]);
});

test("a required list that is missing or no list is a bad field, on both sides", () => {
  const head = json(encodeHead(HEAD));
  const manifest = json(encodeManifest(MANIFEST));
  const invalid = { ok: false, reason: "invalid" };
  const { proxy, revoke } = Proxy.revocable([], {});
  revoke();
  for (const bad of [undefined, null, "", 0, {}, { length: 0 }]) {
    assert.deepEqual(readTraceFile(JSON.stringify({ ...head, open: bad })), invalid);
    assert.deepEqual(readTraceManifest(JSON.stringify({ ...manifest, procs: bad })), invalid);
  }
  for (const bad of [undefined, null, "", 0, {}, proxy] as unknown as never[]) {
    assert.equal(encodeHead({ ...HEAD, open: bad }), undefined);
    assert.equal(encodeManifest({ ...MANIFEST, processes: bad }), undefined);
  }
  // Within a real list, an entry that lacks a list is a bad entry.
  for (const key of ["files", "vanished", "gaps"]) {
    const { [key]: _, ...proc } = manifest.procs[0];
    assert.deepEqual(readTraceManifest(JSON.stringify({ ...manifest, procs: [proc] })), {
      ok: true,
      manifest: { version: 1, ...MANIFEST, processes: [] },
    });
  }
  assert.deepEqual(readHead({ ...head, open: [] }).open, [], "an empty list is a list");
});

test("manifest: bad numbers, gaps and processes are dropped, the rest is kept", () => {
  const bad = ["acme-prod/t7", 0, 1e308] as unknown as number[];
  const lists = {
    files: [...bad, ...PROCESS.files],
    vanished: [...bad, ...PROCESS.vanished],
    gaps: [{ from: 6, to: 5 }, { from: 0, to: 1 }, ...PROCESS.gaps],
  };
  const processes = [
    { ...PROCESS, ...lists },
    { ...PROCESS, process: "jane-laptop" },
  ];
  const line = json(encodeManifest(MANIFEST));
  assert.deepEqual(json(encodeManifest({ ...MANIFEST, processes })), line);
  const [proc] = line.procs;
  const procs = [
    { ...proc, ...lists },
    { ...proc, proc: "jane-laptop" },
  ];
  assert.deepEqual(readTraceManifest(JSON.stringify({ ...line, procs })), {
    ok: true,
    manifest: { version: 1, ...MANIFEST },
  });
});

// ---- Nothing throws ----

test("no input makes an encoder throw, and a getter that throws only loses its field", () => {
  const thrower = (name: string, base: object) =>
    Object.defineProperty({ ...base }, name, {
      enumerable: true,
      get: () => {
        throw new Error("/Users/jane/acme");
      },
    });
  const { code: _, ...rest } = json(encodeSpan(SPAN));
  assert.deepEqual(json(encodeSpan(thrower("code", SPAN) as TraceSpanRecord)), rest);
  const { proxy, revoke } = Proxy.revocable([], {});
  revoke();
  const error = thrower("code", new Error("/Users/jane/acme"));
  for (const { name, record, encode } of SURFACES) {
    for (const input of [undefined, null, 1, "x", [], error, proxy, () => 1])
      assert.equal(encode(input), undefined, name);
    for (const key of Object.keys(record)) {
      assertClean(encode(thrower(key, record)) ?? "", `${name}.${key}`);
      for (const input of [proxy, error, 1n, Symbol("jane")])
        assertClean(encode({ ...record, [key]: input }) ?? "", `${name}.${key}`);
    }
  }
});

test("no text makes a reader throw", () => {
  const deep = "[".repeat(200_000);
  for (const text of ["", "\n", "null", "1", "[]", "{}", "{", deep, "\0", '{"k":"head"}']) {
    assert.deepEqual(readTraceFile(text), { ok: false, reason: "invalid" });
    assert.deepEqual(readTraceManifest(text), { ok: false, reason: "invalid" });
  }
  assert.equal(read(deep, "\nnull\n", "7\n", "[]\n", '{"k":"other"}\n').skipped, 5);
});

test("a value that is not a string is invalid for every reader, also if it turns into good text", () => {
  const posing = (text: string) => ({ toString: () => text });
  for (const value of [undefined, null, 1, 1n, Symbol("jane"), Object.create(null), [HEAD_LINE]]) {
    assert.deepEqual(readTraceFile(value as string), { ok: false, reason: "invalid" });
    assert.deepEqual(readTraceManifest(value as string), { ok: false, reason: "invalid" });
    assert.equal(parseTraceFileName(value as string), undefined);
  }
  const invalid = { ok: false, reason: "invalid" };
  assert.deepEqual(readTraceFile(posing(HEAD_LINE) as unknown as string), invalid);
  assert.deepEqual(
    readTraceManifest(posing(encodeManifest(MANIFEST)!) as unknown as string),
    invalid,
  );
  assert.equal(parseTraceFileName(posing(traceFileName(FILE)!) as unknown as string), undefined);
});

// ---- The reader ----

test("a torn last line is skipped and counted, the lines before it are kept", () => {
  const torn = encodeSpan({ ...SPAN, id: 9 })!;
  for (const cut of [1, torn.length >> 1, torn.length - 2]) {
    const file = read(encodeSpan(SPAN), torn.slice(0, cut));
    assert.deepEqual([file.operations.map((o) => o.id), file.skipped], [[7], 1]);
  }
});

test("empty lines are not counted, and a batch after a torn line is read", () => {
  const next = encodeSpan({ ...SPAN, id: 9 });
  const file = read(encodeSpan(SPAN)!.slice(0, 20), "\n", "\n", " \t\r\n", next);
  assert.deepEqual([file.operations.map((o) => o.id), file.skipped], [[9], 1]);
  assert.ok(readTraceFile(`\n \n${HEAD_LINE}`).ok, "a file may start with empty lines");
});

test("a file without a head in its first line is refused, and a second head is skipped", () => {
  const span = encodeSpan(SPAN)!;
  assert.deepEqual(readTraceFile(span + HEAD_LINE), { ok: false, reason: "invalid" });
  assert.deepEqual(readTraceFile(HEAD_LINE.slice(0, 30)), { ok: false, reason: "invalid" });
  assert.equal(read(HEAD_LINE, span).skipped, 1);
});

test("one id: late before span before the last open line, in each order", () => {
  const late = encodeSpan(SPAN)!;
  const span = encodeSpan({ ...SPAN, lateUs: undefined })!;
  const open = encodeOpen({ ...SPAN, connection: undefined, sentUs: undefined })!;
  const sent = encodeOpen(SPAN)!;
  const one = (...lines: string[]) => {
    const { operations } = read(...lines);
    assert.equal(operations.length, 1);
    return operations[0]!;
  };
  const orders = <T>(items: T[]): T[][] =>
    items.length < 2
      ? [items]
      : items.flatMap((item, i) =>
          orders(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]),
        );
  for (const order of orders([late, span, open])) assert.deepEqual(one(...order), one(late));
  for (const order of orders([span, open, sent])) assert.deepEqual(one(...order), one(span));
  assert.deepEqual(one(open, sent), one(sent));
  assert.deepEqual(one(sent, open), one(open));
  assert.deepEqual(preferTraceLine(one(late), one(span)), one(late));
});

test("an open operation of the head counts as the first open line of its id", () => {
  const files = ["", encodeSpan({ ...SPAN, id: OPEN.id })!].map((body) => {
    const result = readTraceFile(encodeHead(HEAD)! + body);
    assert.ok(result.ok);
    assert.deepEqual(result.file.head.open, [{ kind: "open", ...OPEN }]);
    return result.file.operations;
  });
  assert.deepEqual(files, [[{ kind: "open", ...OPEN }], [{ kind: "span", ...SPAN, id: OPEN.id }]]);
});

test("another format version is refused as such, for a file and a manifest", () => {
  const head = json(encodeHead(HEAD));
  const manifest = json(encodeManifest(MANIFEST));
  for (const [v, reason] of [
    [0, "version"],
    [2, "version"],
    ["1", "invalid"],
    [undefined, "invalid"],
  ]) {
    assert.deepEqual(readTraceFile(JSON.stringify({ ...head, v })), { ok: false, reason });
    assert.deepEqual(readTraceManifest(JSON.stringify({ ...manifest, v })), { ok: false, reason });
  }
});

// ---- File names ----

const FILE: TraceFileId = {
  startMs: HEAD.startMs,
  pid: HEAD.pid,
  process: HEAD.process,
  number: 12,
};

test("file name: round trip", () => {
  const name = traceFileName(FILE);
  assert.equal(name, `1800000000000-4242-${uuid(9)}-12.jsonl`);
  assert.deepEqual(parseTraceFileName(name!), FILE);
});

test("file name: only the exact form is recognised or built", () => {
  const good = traceFileName(FILE)!;
  for (const name of [
    "",
    `./${good}`,
    `../${good}`,
    `${good}\n`,
    `${good}.tmp`,
    `0${good}`,
    good.replace("-12.", "-012."),
    good.replace("-12.", "-0."),
    good.replace("-12.", "-99999999999999999999."),
    good.replace("-4242-", "-0-"),
    good.replace("-4242-", "-jane-laptop-"),
    good.replace(uuid(9), "ABCDEF00-0000-4000-8000-000000000001"),
    "manifest.json",
  ])
    assert.equal(parseTraceFileName(name), undefined, JSON.stringify(name));
  assert.equal(traceFileName({ ...FILE, process: "../../jane" }), undefined);
  assert.equal(traceFileName({ ...FILE, number: 0 }), undefined);
  assert.equal(traceFileName({ ...FILE, pid: 1e308 }), undefined);
  assert.equal(traceFileName(null as unknown as TraceFileId), undefined);
});
