import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  encodeClock,
  encodeHead,
  encodeOpen,
  encodeSpan,
  readTraceFile,
} from "../kinds/trace-format.ts";
import { readTraceManifest, encodeManifest } from "../kinds/trace-format.ts";
import type { TraceHeadRecord, TraceSpanRecord } from "../ports/trace.ts";
import { callsWaitedBehind, exportTrace, type TraceExportInput } from "./trace-export.ts";

// Every original value is long and odd, so that a search of the output for it means something.
const WALL_MS = 1_798_123_456_789;
const BOOT_US = 987_654_321_000;
const HOST_A = "a1".repeat(32);
const HOST_B = "b2".repeat(32);
const BOOT_A = "c3".repeat(32);
const uuid = (n: number) =>
  `${n}${n}${n}${n}${n}${n}${n}${n}-7777-4777-8777-${String(n).repeat(12)}`;
const OWNER = uuid(1);
const CHILD = uuid(2);
const OTHER = uuid(3);
const RUN = uuid(4);
const REQUEST = uuid(5);
const RECORD = uuid(6);

/** A time: milliseconds after the start of the scenario, as a monotonic reading in microseconds. */
const at = (ms: number) => BOOT_US + ms * 1000;

interface Process {
  process: string;
  pid: number;
  role?: TraceHeadRecord["role"];
  head?: Partial<TraceHeadRecord>;
}

const OWNER_PROCESS: Process = { process: OWNER, pid: 48213, role: "owner" };
const CHILD_PROCESS: Process = {
  process: CHILD,
  pid: 59371,
  role: "child",
  head: { run: RUN, depth: 1, terminal: "t73", startUs: at(300), startMs: WALL_MS + 300 },
};

/** A span that ran from `start` to `end` (milliseconds). */
const span = (
  id: number,
  op: TraceSpanRecord["op"],
  start: number,
  end: number,
  more: Partial<TraceSpanRecord> = {},
): TraceSpanRecord => ({
  id: 9000 + id,
  op,
  startUs: at(start),
  durationUs: (end - start) * 1000,
  outcome: "ok",
  ...more,
});

/** A call on connection 41, sent 1 ms after its start. */
const call = (
  id: number,
  op: TraceSpanRecord["op"],
  start: number,
  end: number,
  more: Partial<TraceSpanRecord> = {},
): TraceSpanRecord => span(id, op, start, end, { connection: 41, sentUs: 1000, ...more });

const open = (record: TraceSpanRecord): TraceSpanRecord => {
  const copy = { ...record };
  delete copy.durationUs;
  delete copy.outcome;
  return copy;
};

interface FileOptions {
  number?: number;
  spans?: TraceSpanRecord[];
  /** Open operations, as lines after the head. */
  open?: TraceSpanRecord[];
  clock?: number;
  /** How late the tick of that clock line was, in milliseconds. */
  late?: number;
  lost?: number;
  torn?: boolean;
}

function file(
  who: Process,
  {
    number = 1,
    spans = [],
    open: opened = [],
    clock,
    late = 0,
    lost = 0,
    torn = false,
  }: FileOptions = {},
): TraceExportInput["files"][number] {
  const head = encodeHead({
    startMs: WALL_MS,
    pid: who.pid,
    process: who.process,
    role: who.role ?? "owner",
    startUs: at(0),
    hostHash: HOST_A,
    bootHash: BOOT_A,
    open: [],
    lost: 0,
    ...who.head,
  });
  const lines = [
    head,
    ...opened.map(encodeOpen),
    ...spans.map(encodeSpan),
    clock === undefined
      ? undefined
      : encodeClock({
          monotonicUs: at(clock),
          wallMs: WALL_MS + clock,
          tickLateUs: late * 1000,
          lost,
        }),
    torn ? '{"k":"span","id":' : undefined,
  ];
  return { number, read: readTraceFile(lines.filter(Boolean).join("")) };
}

const run = (files: TraceExportInput["files"], more: Partial<TraceExportInput> = {}) =>
  exportTrace({ files, sameBootWithinMs: 2000, ...more });

/** One owner that made these calls, in one file. */
const calls = (...spans: TraceSpanRecord[]) => [file(OWNER_PROCESS, { spans })];

const read = (start: number, end: number, more: Partial<TraceSpanRecord> = {}) =>
  call(1, "hc.terminal.read", start, end, more);
const get = (start: number, end: number, more: Partial<TraceSpanRecord> = {}) =>
  call(2, "hc.terminal.get", start, end, more);
const list = (start: number, end: number, more: Partial<TraceSpanRecord> = {}) =>
  call(3, "hc.terminal.list", start, end, more);
const gaveUp = { outcome: "error", code: "timeout" } as const;

const SCENARIOS: Record<string, () => TraceExportInput["files"]> = {
  overlapping: () => [
    file(OWNER_PROCESS, {
      spans: [
        span(1, "delegation.delegate", 0, 900, { run: RUN, request: REQUEST }),
        span(2, "messaging.steer", 100, 500, { record: RECORD }),
        span(3, "messaging.steer", 200, 400),
      ],
    }),
  ],
  open: () => [
    file(OWNER_PROCESS, { spans: [call(1, "hc.terminal.run", 100, 200, { terminal: "t73" })] }),
    file(
      {
        ...CHILD_PROCESS,
        head: { ...CHILD_PROCESS.head, open: [open(span(1, "child-runtime.start", 310, 310))] },
      },
      { open: [open(call(2, "hc.terminal.get", 320, 320))] },
    ),
    file(
      { process: OTHER, pid: 61001, role: "owner" },
      { spans: [span(1, "status.scan", 0, 800)] },
    ),
  ],
  truncated: () => [
    file(OWNER_PROCESS, {
      number: 3,
      spans: [span(1, "status.scan", 0, 100)],
      clock: 110,
      lost: 7,
    }),
    file(OWNER_PROCESS, {
      number: 6,
      spans: [span(2, "status.refresh", 400, 500)],
      clock: 510,
      lost: 7,
      torn: true,
    }),
  ],
  // The late line counts, although a line without it and an open one are written after it.
  late: () => [
    file(OWNER_PROCESS, { number: 1, spans: [read(0, 100, gaveUp)] }),
    file(OWNER_PROCESS, { number: 2, spans: [read(0, 100, { ...gaveUp, lateUs: 25_000_000 })] }),
    file(OWNER_PROCESS, { number: 3, spans: [read(0, 100, gaveUp)] }),
    file(OWNER_PROCESS, { number: 4, open: [open(read(0, 100))] }),
  ],
  "launch-without-a-file": () => [
    file(OWNER_PROCESS, {
      spans: [
        call(1, "hc.terminal.run", 100, 200, { terminal: "t73" }),
        call(2, "hc.terminal.run", 210, 250, { terminal: "t88" }),
        call(3, "hc.terminal.run", 260, 290, { terminal: "elsewhere/t5" }),
      ],
    }),
    file(CHILD_PROCESS, { spans: [span(1, "child-runtime.start", 310, 400)] }),
  ],
  "answers-in-order": () => calls(read(0, 100), get(10, 150), list(200, 250)),
  "answers-overtaking": () => calls(read(0, 25_000), get(10, 20)),
  "answers-chain": () => calls(read(0, 25_000), get(10, 25_100), list(25_050, 25_200)),
  "answers-given-up-late": () =>
    calls(read(0, 25_000), get(10, 5010, { ...gaveUp, lateUs: 24_995_000 })),
  "answers-given-up": () => calls(read(0, 25_000), get(10, 5010, gaveUp)),
  "answers-hc-error": () =>
    calls(read(0, 100, { outcome: "error", code: "not_found", lateUs: 100_000 }), get(10, 130)),
  // No answer in the window. The second process shows that the trace ends after the hung one does.
  "unanswered-read-open": () => [
    file(OWNER_PROCESS, {
      spans: [get(10, 5010, gaveUp)],
      open: [open(read(0, 0)), open(list(6000, 6000))],
      clock: 30_000,
    }),
    file({ process: OTHER, pid: 61001 }, { spans: [span(1, "status.scan", 0, 40_000)] }),
  ],
  "unanswered-read-given-up": () => [
    file(OWNER_PROCESS, {
      spans: [read(0, 4000, gaveUp), get(10, 5010, gaveUp)],
      open: [open(list(6000, 6000))],
      clock: 30_000,
    }),
  ],
  // The read is unanswered, but the list sent after it was answered: it held nothing up.
  "unanswered-overtaken": () => [
    file(OWNER_PROCESS, {
      spans: [call(2, "hc.terminal.list", 10, 20), call(3, "hc.terminal.get", 30, 5030, gaveUp)],
      open: [open(read(0, 0))],
      clock: 30_000,
    }),
  ],
  "answers-broken-connection": () =>
    calls(
      read(0, 100, { outcome: "error", code: "protocol" }),
      get(10, 100, { outcome: "error", code: "protocol" }),
    ),
};

const golden = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../test/fixtures/trace-export/${name}.json`, import.meta.url), "utf8"),
  );

for (const [name, files] of Object.entries(SCENARIOS))
  test(`trace export: golden ${name}`, () => {
    assert.deepEqual(run(files()), golden(name));
  });

/** For each drawn operation: the wait inside it as [name, from, to] in milliseconds. */
const waits = (files: TraceExportInput["files"]) =>
  run(files)
    .trace.traceEvents.filter((event) => event.name.startsWith("behind "))
    .map((event) => [event.ph, event.name, event.ts! / 1000]);

test("trace export: who waited behind whom, for each order of answers", () => {
  const behind = (from: number, to: number) => [
    ["b", "behind hc.terminal.read", from],
    ["e", "behind hc.terminal.read", to],
  ];
  const of = (name: string) => waits(SCENARIOS[name]!());
  assert.deepEqual(of("answers-in-order"), behind(11, 100));
  assert.deepEqual(of("answers-overtaking"), []);
  // The first call was answered before the third was sent: the second held that one up.
  assert.deepEqual(
    of("answers-chain").filter(([, , ts]) => (ts as number) > 25_000),
    [
      ["b", "behind hc.terminal.get", 25_051],
      ["e", "behind hc.terminal.get", 25_100],
    ],
  );
  assert.deepEqual(of("answers-given-up-late"), behind(11, 5010));
  assert.deepEqual(of("answers-given-up"), behind(11, 5010));
  assert.deepEqual(of("answers-hc-error"), behind(11, 100));
  // Neither was answered: the second waited until the connection broke.
  assert.deepEqual(of("answers-broken-connection"), behind(11, 100));
  // Sorted by time: the get given up at 5010, then the list that is open, until the last known time.
  const unanswered = [
    ["b", "behind hc.terminal.read", 11],
    ["e", "behind hc.terminal.read", 5010],
    ["b", "behind hc.terminal.read", 6001],
    ["e", "behind hc.terminal.read", 30_000],
  ];
  assert.deepEqual(of("unanswered-read-open"), unanswered);
  assert.deepEqual(of("unanswered-read-given-up"), unanswered);
  assert.deepEqual(of("unanswered-overtaken"), []);
});

test("trace export: calls of other connections and of other processes are not waited for", () => {
  assert.deepEqual(waits(calls(read(0, 100), get(10, 150, { connection: 42 }))), []);
  assert.deepEqual(
    waits([
      file(OWNER_PROCESS, { spans: [read(0, 100)] }),
      file({ process: OTHER, pid: 61001 }, { spans: [get(10, 150)] }),
    ]),
    [],
  );
});

test("trace export: the rule names the answered call that was sent before and answered last", () => {
  const c = (id: number, sentUs: number, answeredUs?: number, endUs = answeredUs ?? 500) => ({
    id,
    op: "hc.terminal.get",
    sentUs,
    endUs,
    ...(answeredUs === undefined ? {} : { answeredUs }),
  });
  const found = (...list: ReturnType<typeof c>[]) =>
    [...callsWaitedBehind(list)].map(([id, wait]) => [id, wait.behind.id, wait.untilUs]);
  assert.deepEqual(found(c(1, 0, 100), c(2, 10, 200), c(3, 20, 300)), [
    [2, 1, 100],
    // The second took 100 of its own, more than the 80 that were left of the first.
    [3, 2, 200],
  ]);
  // Never answered: nothing to wait for. Answered before the sending, or after the own answer: no wait.
  assert.deepEqual(found(c(1, 0), c(2, 10, 200)), []);
  assert.deepEqual(found(c(1, 0, 10), c(2, 10, 200)), []);
  assert.deepEqual(found(c(1, 0, 300), c(2, 10, 200)), []);
  assert.deepEqual(found(c(2, 10, 200), c(1, 0, 100)), [[2, 1, 100]]);
});

test("trace export: a call without an answer waited for an earlier request that had none", () => {
  const c = (id: number, sentUs: number, endUs: number, answeredUs?: number) => ({
    id,
    op: "hc.terminal.get",
    sentUs,
    endUs,
    ...(answeredUs === undefined ? {} : { answeredUs }),
  });
  const found = (...list: ReturnType<typeof c>[]) =>
    [...callsWaitedBehind(list)].map(([id, wait]) => [id, wait.behind.id, wait.untilUs]);
  // The first is named, as the second has no time of its own yet; the wait ends with the waiting call.
  assert.deepEqual(found(c(1, 0, 400), c(2, 10, 500), c(3, 20, 300)), [
    [2, 1, 500],
    [3, 1, 300],
  ]);
  // The earlier one is answered after the waiting call has ended.
  assert.deepEqual(found(c(1, 0, 50, 900), c(2, 10, 300)), [[2, 1, 300]]);
  // Answered before that end: the wait ends with that answer.
  assert.deepEqual(found(c(1, 0, 100, 100), c(2, 10, 300)), [[2, 1, 100]]);
  // A call with an answer, however late, is not given the rule for calls without one.
  assert.deepEqual(found(c(1, 0, 50, 600), c(2, 10, 300, 900)), [[2, 1, 600]]);
  // Overtaken by a later answer, so the second is not held up by the first.
  assert.deepEqual(found(c(1, 0, 50), c(2, 10, 20, 20), c(3, 30, 300)), []);
  // One that was answered later than a request sent after it is overtaken too.
  assert.deepEqual(found(c(1, 0, 50, 900), c(2, 10, 20, 20), c(3, 30, 300)), []);
});

test("trace export: each request has its own time, and the one that fills the wait is named", () => {
  const c = (id: number, sentUs: number, answeredUs?: number, endUs = answeredUs ?? 500) => ({
    id,
    op: "hc.terminal.get",
    sentUs,
    endUs,
    ...(answeredUs === undefined ? {} : { answeredUs }),
  });
  const found = (...list: ReturnType<typeof c>[]) =>
    [...callsWaitedBehind(list)].map(([id, wait]) => [id, wait.behind.id, wait.untilUs]);
  // A quick call just before a slow one is not blamed for it.
  assert.deepEqual(found(c(1, 0, 20), c(2, 1, 100), c(3, 5, undefined, 50)), [
    [2, 1, 20],
    [3, 2, 50],
  ]);
  // A slow call with two behind it, all answered in one chunk: it is named for both.
  assert.deepEqual(found(c(1, 0, 25_000), c(2, 10, 25_000), c(3, 20, 25_000)), [
    [2, 1, 25_000],
    [3, 1, 25_000],
  ]);
  // Sent at the same moment: the lower number was sent first.
  assert.deepEqual(found(c(2, 0, 100), c(1, 0, 100)), [[2, 1, 100]]);
  // Equal answer times overtake nothing, so both can still hold up a call without an answer.
  assert.deepEqual(found(c(1, 0, 100), c(2, 0, 100), c(3, 5, undefined, 50)), [
    [2, 1, 100],
    [3, 1, 50],
  ]);
  // An answer at the moment of the sending held nothing up.
  assert.deepEqual(found(c(1, 0, 10), c(2, 10, 20)), []);
  // Chosen over what is drawn: of a call given up at 110, the first request fills nearly all.
  assert.deepEqual(found(c(1, 0, 100), c(2, 1, 1000), c(3, 5, 2000, 110)), [
    [2, 1, 100],
    [3, 1, 1000],
  ]);
  // The request that this call overtook is not named, although its time covers the whole wait.
  assert.deepEqual(found(c(1, 0, 30), c(2, 1, 900), c(3, 5, 100)), [
    [2, 1, 30],
    [3, 1, 30],
  ]);
});

/** The rule of callsWaitedBehind, written out without its shortcuts. */
function slowly(calls: Parameters<typeof callsWaitedBehind>[0]) {
  const sent = [...calls].sort((a, b) => a.sentUs - b.sentUs || a.id - b.id);
  const answer = (index: number) => sent[index]!.answeredUs ?? Infinity;
  const found: [id: number, behind: number, untilUs: number][] = [];
  const ownFrom = sent.map((call) => call.sentUs);
  sent.forEach((call, index) => {
    const overtaken = (other: number) =>
      sent.some((_, later) => later > other && answer(later) < answer(other));
    const holders = [...sent.keys()].filter(
      (other) =>
        other < index &&
        answer(other) > call.sentUs &&
        (call.answeredUs === undefined ? !overtaken(other) : answer(other) <= call.answeredUs),
    );
    if (holders.length === 0) return;
    const inAllThatTime = holders.some((other) => answer(other) >= call.endUs);
    const untilUs =
      call.answeredUs === undefined && inAllThatTime
        ? call.endUs
        : Math.max(...holders.map(answer));
    const overlap = holders.map((other) => {
      let shared = 0;
      for (let us = call.sentUs; us < Math.min(untilUs, call.endUs); us += 1)
        if (us >= ownFrom[other]! && us < answer(other)) shared += 1;
      return shared;
    });
    const named = holders[overlap.indexOf(Math.max(...overlap))]!;
    ownFrom[index] = untilUs;
    found.push([call.id, sent[named]!.id, untilUs]);
  });
  return found;
}

test("trace export: the rule agrees with a slow, direct version of it on random connections", () => {
  let state = 482;
  const below = (limit: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
  let waited = 0;
  for (let round = 0; round < 3000; round += 1) {
    const calls = Array.from({ length: 2 + below(7) }, (_, index) => {
      const sentUs = below(30);
      const answeredUs = sentUs + below(40);
      const kind = below(4);
      // Ended with its answer, given up before it, or given up without one.
      return {
        id: index,
        op: "hc.terminal.get",
        sentUs,
        endUs: kind < 2 ? answeredUs : sentUs + below(40),
        ...(kind === 3 ? {} : { answeredUs: kind === 2 ? answeredUs + 40 : answeredUs }),
      };
    });
    const actual = [...callsWaitedBehind(calls)].map(([id, wait]) => [
      id,
      wait.behind.id,
      wait.untilUs,
    ]);
    assert.deepEqual(actual, slowly(calls), JSON.stringify(calls));
    waited += actual.length;
  }
  // The inputs reach the rule: most of them hold calls that waited.
  assert.ok(waited > 3000, String(waited));
});

test("trace export: an arrow leads from the last run of the terminal before the child's start", () => {
  const runs = (...starts: number[]) =>
    starts.map((start, index) =>
      call(index + 1, "hc.terminal.run", start, start + 1, { terminal: "t73" }),
    );
  const arrows = (files: TraceExportInput["files"]) =>
    run(files)
      .trace.traceEvents.filter((event) => event.bind_id !== undefined)
      .map((event) => [event.name, event.flow_out ? "out" : "in", event.ts! / 1000]);
  const child = file(CHILD_PROCESS);
  assert.deepEqual(arrows([file(OWNER_PROCESS, { spans: runs(10, 100, 400) }), child]), [
    ["hc.terminal.run", "out", 90],
    ["process start", "in", 290],
  ]);
  // Only a run after the start, a run on another host or in another boot, and no host hash at all.
  const elsewhere = { bootHash: "d4".repeat(32) };
  const hostless = { hostHash: undefined };
  for (const files of [
    [file(OWNER_PROCESS, { spans: runs(400) }), child],
    [file({ ...OWNER_PROCESS, head: { hostHash: HOST_B } }, { spans: runs(100) }), child],
    [file({ ...OWNER_PROCESS, head: elsewhere }, { spans: runs(100) }), child],
    [
      file({ ...OWNER_PROCESS, head: hostless }, { spans: runs(100) }),
      file({ ...CHILD_PROCESS, head: { ...CHILD_PROCESS.head, ...hostless } }),
    ],
  ]) {
    assert.deepEqual(arrows(files), []);
    assert.match(noticesOf(files), /No arrow leads to child \d.*no launch of its terminal/);
  }
});

const noticesOf = (files: TraceExportInput["files"]) => run(files).notices.join("\n");

const arrowsOf = (files: TraceExportInput["files"]) =>
  run(files).trace.traceEvents.filter((event) => event.bind_id !== undefined).length;

const launchRun = (id: number, start: number, more: Partial<TraceSpanRecord> = {}) =>
  call(id, "hc.terminal.run", start, start + 1, { terminal: "t73", ...more });

test("trace export: one launch leads to one child, and only a child is led to", () => {
  const second = file({
    ...CHILD_PROCESS,
    process: OTHER,
    head: { ...CHILD_PROCESS.head, startUs: at(500) },
  });
  const files = [file(OWNER_PROCESS, { spans: [launchRun(1, 100)] }), second, file(CHILD_PROCESS)];
  const flowIn = run(files).trace.traceEvents.filter((event) => event.flow_in);
  assert.deepEqual(
    flowIn.map((event) => event.pid),
    [2],
  );
  assert.match(noticesOf(files), /No arrow leads to child 3.*leads to another child/);
  assert.doesNotMatch(noticesOf(files), /has no file/);

  const owner = file({ ...CHILD_PROCESS, role: "owner" });
  const toOwner = [
    file({ ...OWNER_PROCESS, process: OTHER }, { spans: [launchRun(1, 100)] }),
    owner,
  ];
  assert.equal(arrowsOf(toOwner), 0);
  assert.doesNotMatch(noticesOf(toOwner), /No arrow leads to/);
});

test("trace export: a later launch without an answer takes the arrow away", () => {
  const lost = { terminal: undefined };
  const files = (later: TraceSpanRecord, opened = false) => [
    file(OWNER_PROCESS, {
      spans: opened ? [launchRun(1, 100)] : [launchRun(1, 100), later],
      open: opened ? [open(later)] : [],
    }),
    file(CHILD_PROCESS),
  ];
  for (const unanswered of [
    files(launchRun(2, 200, { ...lost, ...gaveUp })),
    files(launchRun(2, 200, lost), true),
    // Given up, and answered after that: the terminal was made, but the caller never learnt it.
    files(launchRun(2, 200, { ...lost, ...gaveUp, lateUs: 5000 })),
    files(launchRun(2, 200, { ...lost, outcome: "aborted", lateUs: 5000 })),
  ]) {
    assert.equal(arrowsOf(unanswered), 0);
    assert.match(
      noticesOf(unanswered),
      /a later launch before its start got no answer in time, so its terminal is not known/,
    );
    assert.doesNotMatch(noticesOf(unanswered), /has no file/);
  }
  // hc refused it, or it was made after the child had started or before the launch that counts.
  const refused = { ...lost, outcome: "error", code: "spawn_failed", lateUs: 1000 } as const;
  for (const harmless of [
    files(launchRun(2, 200, refused)),
    files(launchRun(2, 400, { ...lost, ...gaveUp })),
    files(launchRun(2, 50, { ...lost, ...gaveUp })),
  ]) {
    assert.equal(arrowsOf(harmless), 2);
    assert.doesNotMatch(noticesOf(harmless), /No arrow/);
  }
});

test("trace export: a child whose only possible launch got no answer is told so", () => {
  const launch = launchRun(1, 100, { terminal: undefined, ...gaveUp });
  const files = [file(OWNER_PROCESS, { spans: [launch] }), file(CHILD_PROCESS)];
  assert.match(noticesOf(files), /: a launch before its start got no answer in time/);
  assert.doesNotMatch(noticesOf(files), /is in the window/);
});

test("trace export: a file that the manifest lists and nobody read, and a gap it lists, are stated", () => {
  const kept = (files: number[], gaps: { from: number; to: number }[]) =>
    readTraceManifest(
      encodeManifest({
        keptMs: WALL_MS,
        processes: [{ startMs: WALL_MS, pid: 48213, process: OWNER, files, vanished: [], gaps }],
      })!,
    );
  const files = [file(OWNER_PROCESS, { number: 3 })];
  const notices = (manifest: ReturnType<typeof kept>) =>
    run(files, { manifest }).notices.join("\n");
  assert.match(
    notices(kept([3, 4, 5], [])),
    /2 file\(s\) of owner 1 are in the manifest and were not read/,
  );
  assert.match(notices(kept([3], [{ from: 1, to: 2 }])), /owner 1 has a gap of 2 file\(s\)/);
  assert.equal(notices(kept([3], [])), "");
});

test("trace export: a late tick is marked where the event loop stood still", () => {
  const markers = (late: number) =>
    run([file(OWNER_PROCESS, { spans: [span(1, "status.scan", 0, 100)], clock: 900, late })])
      .trace.traceEvents.filter((event) => event.ph === "i")
      .map((event) => [event.name, event.ts! / 1000]);
  assert.deepEqual(markers(700), [["event loop stood still for 700 ms", 900]]);
  assert.deepEqual(markers(0), []);
});

const startOf = (files: TraceExportInput["files"], name: string) =>
  run(files).trace.traceEvents.find((event) => event.ph === "b" && event.name === name)!.ts!;

/** A second process whose wall clock runs 5 s ahead, its monotonic clock agreeing with the owner's. */
const skewed = (head: Partial<TraceHeadRecord>): TraceExportInput["files"] => [
  file(
    { ...OWNER_PROCESS, head: { bootHash: head.bootHash === undefined ? undefined : BOOT_A } },
    {
      spans: [span(1, "status.scan", 100, 200)],
    },
  ),
  file(
    { process: OTHER, pid: 61001, head: { startMs: WALL_MS + 5000, ...head } },
    { spans: [span(1, "status.refresh", 300, 400)] },
  ),
];

test("trace export: one boot orders by the monotonic clock, other hosts by the wall clock", () => {
  const gap = (files: TraceExportInput["files"]) =>
    (startOf(files, "status.refresh") - startOf(files, "status.scan")) / 1000;
  assert.equal(gap(skewed({ bootHash: BOOT_A })), 200);
  assert.deepEqual(run(skewed({ bootHash: BOOT_A })).notices, []);
  const otherHost = skewed({ bootHash: "d4".repeat(32), hostHash: HOST_B });
  assert.equal(gap(otherHost), 5200);
  assert.match(run(otherHost).notices.join("\n"), /2 monotonic clocks.*wall clock/);
});

test("trace export: without a boot id, one boot is offsets within the tolerance", () => {
  const files = (aheadMs: number) => skewed({ bootHash: undefined, startMs: WALL_MS + aheadMs });
  const gap = (aheadMs: number) =>
    (startOf(files(aheadMs), "status.refresh") - startOf(files(aheadMs), "status.scan")) / 1000;
  // Within: the monotonic order, on the offset of one of the two.
  assert.equal(gap(2000), 200);
  assert.deepEqual(run(files(2000)).notices, []);
  assert.equal(gap(2001), 2201);
  assert.equal(run(files(2001)).notices.length, 1);
});

const manifest = (vanished: number[]) =>
  readTraceManifest(
    encodeManifest({
      keptMs: WALL_MS,
      processes: [
        { startMs: WALL_MS, pid: 48213, process: OWNER, files: [3], vanished, gaps: [] },
        { startMs: WALL_MS, pid: 61001, process: OTHER, files: [1], vanished: [9], gaps: [] },
      ],
    })!,
  );

test("trace export: what is missing is stated, and nothing when nothing is", () => {
  const files = [
    ...SCENARIOS.truncated!(),
    { number: 1, read: readTraceFile('{"k":"head","v":2}') },
    { number: 2, read: readTraceFile("torn") },
  ];
  const notices = run(files, { manifest: manifest([2, 4]), unreadable: 3 }).notices.join("\n");
  for (const expected of [
    /1 trace file\(s\) have another format version/,
    /1 file\(s\) have no usable first line/,
    /3 trace file\(s\) could not be read/,
    /1 process\(es\) of the manifest have no usable file/,
    /1 file\(s\) of these processes vanished/,
    /owner 1 lost 7 span\(s\)/,
    /owner 1 has a gap of 1 file\(s\)/,
    /2 file\(s\) of owner 1 vanished/,
    /owner 1 has 1 unusable line\(s\)/,
  ])
    assert.match(notices, expected);
  assert.match(
    run([], { manifest: readTraceManifest("x") }).notices.join("\n"),
    /manifest cannot be used/,
  );
  assert.match(run([]).notices.join("\n"), /No usable trace file.*trace\.enabled/);
  assert.deepEqual(run(SCENARIOS.overlapping!()).notices, []);
});

test("trace export: processes are numbered by when they started, not by their files", () => {
  const later = file(
    { process: OTHER, pid: 61001, role: "command", head: { startUs: at(500) } },
    { number: 1 },
  );
  const names = run([later, file(OWNER_PROCESS, { number: 2 })])
    .trace.traceEvents.filter((event) => event.name === "process_name")
    .map((event) => event.args!.name);
  assert.deepEqual(names, ["owner 1", "command 2"]);
});

test("trace export: the order of the files does not change the output", () => {
  const files = [
    ...SCENARIOS.open!(),
    ...SCENARIOS.truncated!(),
    ...SCENARIOS.late!(),
    ...SCENARIOS["launch-without-a-file"]!(),
  ];
  const expected = JSON.stringify(run(files));
  for (let shift = 0; shift < files.length; shift += 1) {
    const rotated = [...files.slice(shift), ...files.slice(0, shift)];
    assert.equal(JSON.stringify(run(rotated)), expected);
    assert.equal(JSON.stringify(run(rotated.reverse())), expected);
  }
});

test("trace export: no original id, pid, hash or wall time is in the output", () => {
  const spans = [
    span(1, "delegation.delegate", 100, 900, { run: RUN, request: REQUEST, record: RECORD }),
    call(2, "hc.terminal.run", 110, 200, { terminal: "t73" }),
    call(3, "hc.terminal.run", 210, 300, { terminal: "t88" }),
  ];
  const result = JSON.stringify(
    run(
      [
        file(OWNER_PROCESS, { number: 2, spans, clock: 950, lost: 1 }),
        file(CHILD_PROCESS, { spans: [span(4, "child-runtime.start", 310, 400, { run: RUN })] }),
        file({ process: OTHER, pid: 61001, head: { hostHash: HOST_B, bootHash: "d4".repeat(32) } }),
      ],
      { manifest: manifest([1]) },
    ),
  );
  const originals = [OWNER, CHILD, OTHER, RUN, REQUEST, RECORD, HOST_A, HOST_B, BOOT_A]
    .concat("d4".repeat(32), "48213", "59371", "61001", "t73", "t88", "9001", "9002", "9004")
    // Wall and monotonic readings, in either unit: their leading digits.
    .concat("1798123", "987654");
  for (const original of originals) assert.ok(!result.includes(original), original);
  // The search can fail: the new numbers that replace them are there.
  for (const label of ["run 1", "request 1", "record 1", "terminal 1", "host 2"])
    assert.ok(result.includes(label), label);
});
