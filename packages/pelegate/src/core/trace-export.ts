// The converter from trace files to the Chrome JSON trace that Perfetto opens
// (docs/design-trace.md, sections 4 to 7). Pure: what it reads and what the reader of the files knows
// are its input, so the same input in any order gives the same output.
//
// Decisions:
// - No id, pid, hash or wall-clock time of the input reaches the output: processes, hosts, runs,
//   requests, records and terminals get new numbers, and times count from the first event shown.
// - All processes of one boot share one offset to the wall clock, so that the monotonic clock alone
//   orders them; boots are lined up by wall clock and nothing is corrected.
// - An operation without an end is drawn to the end of the trace and named "(open)": how long its
//   process lived is not known.
// - A given-up call stays as long as it was drawn; a later answer is stated in its arguments.

import { preferTraceLine } from "../kinds/trace-format.ts";
import type {
  TraceClockLine,
  TraceFileRead,
  TraceHead,
  TraceManifestRead,
  TraceOpenLine,
  TraceSpanLine,
} from "../ports/trace.ts";

export interface TraceExportInput {
  /** Each file that was read, with the number in its name. */
  files: readonly { number: number; read: TraceFileRead }[];
  /** The manifest of a kept window. */
  manifest?: TraceManifestRead;
  /** Trace files that the caller found and could not read. */
  unreadable?: number;
  /** How far wall minus monotonic time may differ within one boot; the caller passes the setting. */
  sameBootWithinMs: number;
}

export interface TraceEventRecord {
  ph: "M" | "b" | "e" | "i";
  name: string;
  pid: number;
  tid: number;
  ts?: number;
  cat?: string;
  id2?: { local: string };
  s?: "p";
  bind_id?: number;
  flow_in?: true;
  flow_out?: true;
  args?: Record<string, string | number>;
}

export interface TraceExport {
  trace: { displayTimeUnit: "ms"; traceEvents: TraceEventRecord[] };
  notices: string[];
}

// ---- Waiting behind another call ----

/** A request of one connection. All times are on the same monotonic clock. */
export interface ConnectionCall {
  id: number;
  op: string;
  sentUs: number;
  /** When the call ended; for an open one, the end of what is known of its process. */
  endUs: number;
  /** When hc's answer came; absent when none did. */
  answeredUs?: number;
}

export interface CallWait {
  /** The call that is named: the one whose own time takes up most of the wait. */
  behind: ConnectionCall;
  /** When the wait ended: with an answer, or with the call that was still waiting. */
  untilUs: number;
}

/**
 * For the calls of one connection: the call that each waited for, and until when. Calls that waited
 * for nothing have no entry.
 *
 * hc answers the requests of a connection in order. A call has waited from its sending to the last
 * answer that a request sent before it got before its own. A call without an answer has waited to its
 * end when an earlier request had no answer in all that time, one that a later request overtook not
 * counted. Several requests can share the blame: each has its own time, from its sending or the end
 * of its own wait to its answer, and the one whose own time takes up most of the wait is named, the
 * first sent of equal ones.
 */
export function callsWaitedBehind(calls: readonly ConnectionCall[]): Map<number, CallWait> {
  const sent = [...calls].sort((a, b) => a.sentUs - b.sentUs || a.id - b.id);
  const waits = new Map<number, CallWait>();
  const answerUs = (call: ConnectionCall) => call.answeredUs ?? Infinity;
  // For each position, the first answer to any request sent after it.
  const laterAnswerUs: number[] = [];
  let earliestUs = Infinity;
  for (let index = sent.length - 1; index >= 0; index -= 1) {
    laterAnswerUs[index] = earliestUs;
    earliestUs = Math.min(earliestUs, answerUs(sent[index]!));
  }
  // The earlier calls that may still hold up a later one, in order of sending.
  let earlier: { call: ConnectionCall; ownFromUs: number; overtaken: boolean }[] = [];
  sent.forEach((call, index) => {
    // Sending times only grow, so an answer that came before this one is of no use to any later call.
    earlier = earlier.filter((other) => answerUs(other.call) > call.sentUs);
    const { answeredUs } = call;
    const holders = earlier.filter((other) =>
      answeredUs === undefined ? !other.overtaken : answerUs(other.call) <= answeredUs,
    );
    let ownFromUs = call.sentUs;
    if (holders.length > 0) {
      const lastUs = holders.reduce((last, other) => Math.max(last, answerUs(other.call)), 0);
      const untilUs = answeredUs === undefined ? Math.min(lastUs, call.endUs) : lastUs;
      // Only the part inside the call is drawn: a given-up call ends before a late answer.
      const drawnUs = Math.min(untilUs, call.endUs);
      const overlapUs = (other: (typeof holders)[number]) =>
        Math.max(
          0,
          Math.min(answerUs(other.call), drawnUs) - Math.max(other.ownFromUs, call.sentUs),
        );
      const named = holders.reduce((most, other) =>
        overlapUs(other) > overlapUs(most) ? other : most,
      );
      waits.set(call.id, { behind: named.call, untilUs });
      ownFromUs = untilUs;
    }
    earlier.push({ call, ownFromUs, overtaken: laterAnswerUs[index]! < answerUs(call) });
  });
  return waits;
}

// ---- Merging the files of one process ----

type Operation = TraceSpanLine | TraceOpenLine;

interface Process {
  head: TraceHead;
  numbers: number[];
  operations: Operation[];
  clocks: TraceClockLine[];
  lost: number;
  skipped: number;
  /** Added to a monotonic reading of this process to put it on the common time line. */
  offsetUs: number;
  /** Which monotonic clock the process reads. */
  boot: string;
  label: string;
  pid: number;
}

const US_PER_MS = 1000; // pelegate-protocol: microseconds in a millisecond

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Not Math.max(...list): a long list does not fit into one call's arguments.
const largest = (values: number[], start: number) =>
  values.reduce((found, value) => Math.max(found, value), start);
const smallest = (values: number[]) =>
  values.reduce((found, value) => Math.min(found, value), Infinity);

const median = (values: number[]): number =>
  values.sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? 0; // pelegate-protocol: the middle of a sorted list

function merge(files: TraceExportInput["files"]): Process[] {
  const read = files.flatMap(({ number, read }) =>
    read.ok ? [{ number, file: read.file, text: JSON.stringify(read.file) }] : [],
  );
  // By number, so that "written later" holds; the content breaks a tie between copies of one file.
  read.sort((a, b) => a.number - b.number || compare(a.text, b.text));
  const processes = new Map<string, Process & { byId: Map<number, Operation> }>();
  for (const { number, file } of read) {
    const { head } = file;
    let found = processes.get(head.process);
    if (!found) {
      found = {
        head,
        numbers: [],
        operations: [],
        byId: new Map(),
        clocks: [],
        lost: 0,
        skipped: 0,
        offsetUs: 0,
        boot: "",
        label: "",
        pid: 0,
      };
      processes.set(head.process, found);
    }
    found.numbers.push(number);
    for (const next of file.operations) {
      const previous = found.byId.get(next.id);
      found.byId.set(next.id, previous ? preferTraceLine(previous, next) : next);
    }
    found.clocks.push(...file.clocks);
    found.lost = largest(
      file.clocks.map((clock) => clock.lost),
      Math.max(found.lost, head.lost),
    );
    found.skipped += file.skipped;
  }
  return [...processes.values()].map(({ byId, ...one }) => ({
    ...one,
    operations: [...byId.values()].sort((a, b) => a.startUs - b.startUs || a.id - b.id),
  }));
}

// ---- Clocks ----

/** Puts every process on one time line and says which processes share a monotonic clock. */
function alignClocks(processes: Process[], toleranceMs: number): void {
  const own = (one: Process): number[] =>
    one.clocks.length > 0
      ? one.clocks.map((clock) => clock.wallMs * US_PER_MS - clock.monotonicUs)
      : [one.head.startMs * US_PER_MS - one.head.startUs];
  const sorted = processes
    .map((one) => ({ one, offset: median(own(one)) }))
    .sort((a, b) => a.offset - b.offset || compare(a.one.head.process, b.one.head.process));
  const boots = new Map<string, Process[]>();
  const anchors = new Map<string, { offset: number; boot: string }>();
  for (const { one, offset } of sorted) {
    const { hostHash, bootHash, process } = one.head;
    let boot: string;
    if (bootHash !== undefined) boot = `${hostHash}/${bootHash}`;
    else if (hostHash === undefined) boot = process;
    else {
      // No boot id: one boot while the offsets agree with that of the first process of the group.
      let anchor = anchors.get(hostHash);
      if (!anchor || offset - anchor.offset > toleranceMs * US_PER_MS) {
        anchor = { offset, boot: process };
        anchors.set(hostHash, anchor);
      }
      boot = anchor.boot;
    }
    one.boot = boot;
    boots.set(boot, [...(boots.get(boot) ?? []), one]);
  }
  for (const members of boots.values()) {
    const offsetUs = median(members.flatMap(own));
    for (const one of members) one.offsetUs = offsetUs;
  }
}

// ---- Notices ----

const milliseconds = (us: number) => Math.ceil(us / US_PER_MS);

function inputNotices(input: TraceExportInput, processes: Process[]): string[] {
  const notices: string[] = [];
  const refused = { version: 0, invalid: 0 };
  for (const { read } of input.files) if (!read.ok) refused[read.reason] += 1;
  if (refused.version > 0)
    notices.push(
      `${refused.version} trace file(s) have another format version and are left out: export with the pelegate version that recorded them.`,
    );
  if (refused.invalid > 0)
    notices.push(
      `${refused.invalid} file(s) have no usable first line and are left out: they are damaged or are not trace files.`,
    );
  if (input.unreadable)
    notices.push(
      `${input.unreadable} trace file(s) could not be read and are left out: check their permissions and size, then export again.`,
    );
  if (input.manifest && !input.manifest.ok)
    notices.push(
      `The manifest cannot be used (${input.manifest.reason}), so files lost while the window was kept are not reported.`,
    );
  if (processes.length === 0)
    notices.push(
      "No usable trace file, so the trace is empty: check that `trace.enabled` is on while the operation runs.",
    );
  return notices;
}

/** The number of file numbers that are missing between the lowest and the highest known one. */
function missingBetween(numbers: number[]): number {
  const known = [...new Set(numbers)].sort((a, b) => a - b);
  return known.length > 0 ? known.at(-1)! - known[0]! + 1 - known.length : 0;
}

function lossNotices(input: TraceExportInput, processes: Process[]): string[] {
  const notices: string[] = [];
  const kept = input.manifest?.ok ? input.manifest.manifest.processes : [];
  const absent = kept.filter(
    (entry) => !processes.some((one) => one.head.process === entry.process),
  );
  if (absent.length > 0)
    notices.push(
      `${absent.length} process(es) of the manifest have no usable file: their operations are missing.`,
    );
  const vanishedElsewhere = absent.reduce((sum, entry) => sum + entry.vanished.length, 0);
  if (vanishedElsewhere > 0)
    notices.push(
      `${vanishedElsewhere} file(s) of these processes vanished while the window was kept.`,
    );
  for (const one of processes) {
    const entry = kept.find((candidate) => candidate.process === one.head.process);
    const vanished = entry?.vanished ?? [];
    if (one.lost > 0)
      notices.push(
        `${one.label} lost ${one.lost} span(s) that could not be written in time: check the disk that holds the data root.`,
      );
    const gaps = Math.max(
      missingBetween([...one.numbers, ...vanished]),
      (entry?.gaps ?? []).reduce((sum, gap) => sum + gap.to - gap.from + 1, 0),
    );
    if (gaps > 0)
      notices.push(`${one.label} has a gap of ${gaps} file(s): operations in between are missing.`);
    const unread = (entry?.files ?? []).filter((number) => !one.numbers.includes(number)).length;
    if (unread > 0)
      notices.push(
        `${unread} file(s) of ${one.label} are in the manifest and were not read: their operations are missing.`,
      );
    if (vanished.length > 0)
      notices.push(
        `${vanished.length} file(s) of ${one.label} vanished while the window was kept, so its window is shorter.`,
      );
    if (one.skipped > 0)
      notices.push(
        `${one.label} has ${one.skipped} unusable line(s), such as torn ones, which are skipped.`,
      );
  }
  return notices;
}

// ---- Launches ----

interface Launch {
  from: Process;
  run: Operation;
}

/**
 * For each child, the last `hc.terminal.run` of its terminal in its boot before it started, one child
 * for each launch. No arrow when a later launch that got no answer in time could have created the
 * terminal. Also says which launches have no file and which children no launch.
 */
function matchLaunches(processes: Process[], notices: string[], terminalName: Namer) {
  const runs = processes.flatMap((from) =>
    from.operations.flatMap((run) =>
      run.op === "hc.terminal.run" ? [{ from, run, atUs: run.startUs + from.offsetUs }] : [],
    ),
  );
  const launches = new Map<Process, Launch>();
  /** The launches that a file of a child belongs to, or may belong to. */
  const reached = new Set<Operation>();
  // In the order of the processes, by start: the first child of a launch gets its arrow.
  for (const child of processes) {
    const { role, terminal, hostHash, startUs } = child.head;
    if (role !== "child" || terminal === undefined || terminal === "remote") continue;
    const start = startUs + child.offsetUs;
    const before = runs.filter(
      ({ from, atUs }) => from !== child && from.boot === child.boot && atUs <= start,
    );
    let match: (typeof runs)[number] | undefined;
    for (const launch of before)
      if (launch.run.terminal === terminal && (!match || launch.atUs > match.atUs)) match = launch;
    // Without an answer in time there is no terminal, and hc may have created one all the same.
    const unknown = before.some(
      ({ run, atUs }) =>
        (match === undefined || atUs > match.atUs) &&
        run.terminal === undefined &&
        answerUnheard(run),
    );
    const taken = match !== undefined && reached.has(match.run);
    if (match) reached.add(match.run);
    if (unknown)
      notices.push(
        `No arrow leads to ${child.label}: a ${match ? "later " : ""}launch before its start got no answer in time, so its terminal is not known and could be this one.`,
      );
    else if (match && !taken && hostHash !== undefined) launches.set(child, match);
    else
      notices.push(
        `No arrow leads to ${child.label}: no launch of its terminal in its boot is in the window, or that launch leads to another child. A launch from another machine has none.`,
      );
  }
  let remote = 0;
  for (const { from, run } of runs) {
    if (run.terminal === "remote") remote += 1;
    else if (run.terminal !== undefined && !reached.has(run))
      notices.push(
        `${from.label} launched ${terminalName(from, run.terminal)}, which has no file: the child did not record, uses another data root, or its files are gone.`,
      );
  }
  if (remote > 0) notices.push(`${remote} launch(es) on another machine have no arrow.`);
  return launches;
}

/** States that several clocks are involved. */
function clockNotices(processes: Process[]): string[] {
  const clocks = new Set(processes.map((one) => one.boot)).size;
  return clocks > 1
    ? [
        `The processes read ${clocks} monotonic clocks (several machines or boots). These are lined up by wall clock, so times between them are off by as much as the wall clocks differ.`,
      ]
    : [];
}

// ---- Events ----

type Namer = (owner: Process, id: string) => string;

/** Gives each id a number in the order in which it is asked for. */
function numbering(word: string): (id: string) => string {
  const numbers = new Map<string, number>();
  return (id) => {
    let number = numbers.get(id);
    if (number === undefined) {
      number = numbers.size + 1;
      numbers.set(id, number);
    }
    return `${word} ${number}`;
  };
}

/** Whether hc may have acted for a call without the caller having heard of it before it ended. */
const answerUnheard = (op: Operation) =>
  answeredUs(op) === undefined || (op.kind === "span" && (op.lateUs ?? 0) > op.durationUs);

/** When an answer came: at the end of a call that ended well, otherwise when `lateUs` says. */
function answeredUs(op: Operation): number | undefined {
  if (op.kind === "open") return undefined;
  if (op.lateUs !== undefined) return op.startUs + op.lateUs;
  return op.outcome === "ok" ? op.startUs + op.durationUs : undefined;
}

/** The last moment that the files of a process say anything about, on its monotonic clock. */
function knownEndUs(one: Process): number {
  const readings = one.clocks.map((clock) => clock.monotonicUs);
  for (const op of one.operations) {
    readings.push(op.startUs + (op.sentUs ?? 0));
    if (op.kind === "span")
      readings.push(op.startUs + op.durationUs, op.startUs + (op.lateUs ?? 0));
  }
  return largest(readings, 0);
}

function waitsOf(one: Process): Map<number, CallWait> {
  const openEndUs = knownEndUs(one);
  const connections = new Map<number, ConnectionCall[]>();
  for (const op of one.operations) {
    if (op.connection === undefined || op.sentUs === undefined) continue;
    const at = answeredUs(op);
    const calls = connections.get(op.connection) ?? [];
    calls.push({
      id: op.id,
      op: op.op,
      sentUs: op.startUs + op.sentUs,
      endUs: op.kind === "span" ? op.startUs + op.durationUs : openEndUs,
      ...(at === undefined ? {} : { answeredUs: at }),
    });
    connections.set(op.connection, calls);
  }
  return new Map([...connections.values()].flatMap((calls) => [...callsWaitedBehind(calls)]));
}

export function exportTrace(input: TraceExportInput): TraceExport {
  const processes = merge(input.files);
  alignClocks(processes, input.sameBootWithinMs);
  processes.sort(
    (a, b) =>
      a.head.startUs + a.offsetUs - (b.head.startUs + b.offsetUs) ||
      compare(a.head.process, b.head.process),
  );
  const hostName = numbering("host");
  const hosts = new Set(processes.map((one) => one.head.hostHash ?? "")).size;
  processes.forEach((one, index) => {
    one.pid = index + 1;
    const host = hosts > 1 ? ` on ${hostName(one.head.hostHash ?? "")}` : "";
    one.label = `${one.head.role} ${one.pid}${host}`;
  });
  const runName = numbering("run");
  const requestName = numbering("request");
  const recordName = numbering("record");
  const terminalNumber = numbering("terminal");
  const terminalName: Namer = (owner, id) =>
    id === "remote" ? id : terminalNumber(`${owner.head.hostHash}/${id}`);

  const notices = inputNotices(input, processes);
  notices.push(...lossNotices(input, processes));
  notices.push(...clockNotices(processes));

  const names: TraceEventRecord[] = [];
  for (const one of processes) {
    const ids = { pid: one.pid, tid: one.pid };
    names.push(
      { ph: "M", ...ids, name: "process_name", args: { name: one.label } },
      { ph: "M", ...ids, name: "process_sort_index", args: { sort_index: one.pid } },
      { ph: "M", ...ids, name: "thread_name", args: { name: "main" } },
    );
  }
  // Numbered here, before the launches ask for a terminal: in the order of processes and operations.
  const facts = new Map<Operation, Record<string, string>>();
  for (const one of processes)
    for (const op of one.operations)
      facts.set(op, {
        ...(op.run === undefined ? {} : { run: runName(op.run) }),
        ...(op.request === undefined ? {} : { request: requestName(op.request) }),
        ...(op.record === undefined ? {} : { record: recordName(op.record) }),
        ...(op.terminal === undefined ? {} : { terminal: terminalName(one, op.terminal) }),
      });
  const launches = matchLaunches(processes, notices, terminalName);

  const endUs = processes.reduce(
    (end, one) =>
      largest(
        [
          ...one.clocks.map((clock) => clock.monotonicUs),
          ...one.operations.map((op) => op.startUs + (op.kind === "span" ? op.durationUs : 0)),
        ].map((us) => us + one.offsetUs),
        end,
      ),
    0,
  );

  const events: (TraceEventRecord & { ts: number })[] = [];
  const arrows = new Map<Operation, number>();
  let slices = 0;
  /** An asynchronous slice, with the wait inside it when there is one. */
  const slice = (
    one: Process,
    name: string,
    from: number,
    to: number,
    begin: Partial<TraceEventRecord>,
    wait?: { name: string; from: number; to: number },
  ) => {
    const common = {
      cat: "op",
      id2: { local: `0x${(++slices).toString(16)}` }, // pelegate-protocol: ids are hexadecimal
      pid: one.pid,
      tid: one.pid,
    };
    events.push({ ph: "b", name, ...common, ts: from, ...begin });
    if (wait)
      events.push(
        { ph: "b", name: wait.name, ...common, ts: wait.from },
        { ph: "e", name: wait.name, ...common, ts: wait.to },
      );
    events.push({ ph: "e", name, ...common, ts: to });
  };

  for (const launch of launches.values())
    if (!arrows.has(launch.run)) arrows.set(launch.run, arrows.size + 1);
  for (const one of processes) {
    const waits = waitsOf(one);
    const launch = launches.get(one);
    if (launch) {
      const at = one.head.startUs + one.offsetUs;
      slice(one, "process start", at, at, { bind_id: arrows.get(launch.run)!, flow_in: true });
    }
    for (const op of one.operations) {
      const from = op.startUs + one.offsetUs;
      const open = op.kind === "open";
      const to = open ? Math.max(endUs, from) : from + op.durationUs;
      const wait = waits.get(op.id);
      const sent = from + (op.sentUs ?? 0);
      const until = wait ? Math.min(to, wait.untilUs + one.offsetUs) : sent;
      const arrow = arrows.get(op);
      const args = {
        outcome: open ? "open" : op.outcome,
        ...(!open && op.code !== undefined ? { code: op.code } : {}),
        ...(!open && op.lateUs !== undefined && op.outcome !== "ok"
          ? { answeredAfterUs: op.lateUs }
          : {}),
        ...facts.get(op),
        ...(wait ? { behind: wait.behind.op } : {}),
      };
      slice(
        one,
        open ? `${op.op} (open)` : op.op,
        from,
        to,
        { args, ...(arrow === undefined ? {} : { bind_id: arrow, flow_out: true }) },
        wait && until > sent
          ? { name: `behind ${wait.behind.op}`, from: sent, to: until }
          : undefined,
      );
    }
    const known = [
      ...one.operations.map((op) => op.startUs),
      ...one.clocks.map((clock) => clock.monotonicUs),
    ].map((us) => us + one.offsetUs);
    const marker = (name: string, ts: number) =>
      events.push({ ph: "i", s: "p", cat: "recorder", name, pid: one.pid, tid: one.pid, ts });
    if (known.length > 0 && smallest(one.numbers) > 1)
      marker("older operations are gone", smallest(known));
    if (known.length > 0 && one.lost > 0) marker(`${one.lost} span(s) lost`, largest(known, 0));
    for (const { monotonicUs, tickLateUs } of one.clocks)
      if (tickLateUs > 0)
        marker(
          `event loop stood still for ${milliseconds(tickLateUs)} ms`,
          monotonicUs + one.offsetUs,
        );
  }

  const origin = smallest(events.map((event) => event.ts));
  // Stable, so that the events of one slice stay in the order that nests them.
  events.sort((a, b) => a.ts - b.ts);
  for (const event of events) event.ts -= origin;
  return { trace: { displayTimeUnit: "ms", traceEvents: [...names, ...events] }, notices };
}
