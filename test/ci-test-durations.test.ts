import assert from "node:assert/strict";
import test from "node:test";
import durationsReporter, {
  formatDurations,
  parseTop,
  type ReporterEvent,
} from "../scripts/ci-test-durations.ts";

const abs = (rel: string): string => `${process.cwd()}/${rel}`;
const summary = (rel: string | undefined, ms: number): ReporterEvent => ({
  type: "test:summary",
  data: rel === undefined ? { duration_ms: ms } : { file: abs(rel), duration_ms: ms },
});
const testEvent = (
  type: string,
  rel: string | undefined,
  nesting: number,
  ms: number,
  name?: string,
): ReporterEvent => ({
  type,
  data: {
    file: rel === undefined ? undefined : abs(rel),
    name,
    nesting,
    duration_ms: ms,
    details: { duration_ms: ms },
  } as ReporterEvent["data"],
});

async function report(events: ReporterEvent[], top?: string): Promise<string> {
  const before = process.env.TEST_DURATIONS_TOP;
  if (top === undefined) delete process.env.TEST_DURATIONS_TOP;
  else process.env.TEST_DURATIONS_TOP = top;
  try {
    let out = "";
    for await (const chunk of durationsReporter(
      (async function* () {
        yield* events;
      })(),
    ))
      out += chunk;
    return out;
  } finally {
    if (before === undefined) delete process.env.TEST_DURATIONS_TOP;
    else process.env.TEST_DURATIONS_TOP = before;
  }
}

const rows = (table: string): string[] => table.split("\n").filter((l) => l.startsWith("| `"));

test("duration table: slowest first, capped, with the remainder counted", () => {
  const table = formatDurations(
    [
      { file: "a.test.ts", ms: 10 },
      { file: "b.test.ts", ms: 300 },
      { file: "c.test.ts", ms: 20 },
    ],
    2,
  );
  assert.deepEqual(rows(table), ["| `b.test.ts` | 300 |", "| `c.test.ts` | 20 |"]);
  assert.match(table, /3 test files/);
  assert.match(table, /and 1 faster file\./);
});

test("duration table: the remainder is plural from two files", () => {
  const entries = [10, 20, 30].map((ms) => ({ file: `${ms}.test.ts`, ms }));
  assert.match(formatDurations(entries, 1), /and 2 faster files\./);
  assert.doesNotMatch(formatDurations(entries, 3), /faster/);
});

test("reporter: each file's own summary is its duration, slowest first, paths relative", async () => {
  const table = await report([
    summary("test/a.test.ts", 40),
    summary("test/b.test.ts", 900),
    {
      type: "test:summary",
      data: { file: abs("test/c.test.ts"), duration_ms: "slow" },
    },
  ]);
  assert.deepEqual(rows(table), ["| `test/b.test.ts` | 900 |", "| `test/a.test.ts` | 40 |"]);
  assert.match(table, /2 test files/);
});

test("reporter: a failing file is listed like a passing one", async () => {
  const table = await report([
    testEvent("test:fail", "test/f.test.ts", 0, 5),
    {
      type: "test:summary",
      data: {
        file: abs("test/f.test.ts"),
        duration_ms: 70,
        success: false,
      } as ReporterEvent["data"],
    },
  ]);
  assert.deepEqual(rows(table), ["| `test/f.test.ts` | 70 |"]);
});

test("reporter: pass, fail and nested events do not count, and the run-wide summary has no file", async () => {
  const table = await report([
    testEvent("test:pass", "test/a.test.ts", 0, 1000),
    testEvent("test:fail", "test/a.test.ts", 0, 1000),
    testEvent("test:pass", "test/a.test.ts", 1, 1000),
    testEvent("test:pass", undefined, 0, 1000),
    summary("test/a.test.ts", 25),
    summary(undefined, 5000),
  ]);
  assert.deepEqual(rows(table), ["| `test/a.test.ts` | 25 |"]);
  assert.match(table, /1 test file,/);
});

test("reporter: tests a shared helper registers count for the file that was run", async () => {
  // Node reports such a test with the helper as its `file`; the file's summary names the entry file.
  const table = await report([
    testEvent("test:pass", "test/support/bench-smoke.ts", 0, 1400),
    summary("test/bench-smoke-discovery.test.ts", 1500),
    testEvent("test:pass", "test/support/bench-smoke.ts", 0, 1300),
    testEvent("test:pass", "test/bench-smoke-status.test.ts", 0, 0),
    summary("test/bench-smoke-status.test.ts", 1400),
  ]);
  assert.deepEqual(rows(table), [
    "| `test/bench-smoke-discovery.test.ts` | 1500 |",
    "| `test/bench-smoke-status.test.ts` | 1400 |",
  ]);
  assert.doesNotMatch(table, /support/);
});

test("TEST_DURATIONS_TOP: a positive integer caps the table, anything else keeps the default", async () => {
  assert.equal(parseTop("3"), 3);
  for (const bad of [undefined, "", "0", "-2", "2.5", "many"])
    assert.equal(parseTop(bad), 15, String(bad));
  const events = [1, 2, 3, 4].map((i) => summary(`test/${i}.test.ts`, i));
  assert.equal(rows(await report(events, "2")).length, 2);
  assert.equal(rows(await report(events, "nonsense")).length, 4);
});

const NOTE = / \*$/;

test("reporter: a file that timed out is listed once, by its file-level failure, not added to its finished tests", async () => {
  // The Node 22.19 shape: the finished tests pass, and one top-level failure named after the file
  // already spans the whole file. A load error emits only that failure.
  const table = await report([
    testEvent("test:pass", "test/hang.test.ts", 0, 302, "fast"),
    testEvent("test:fail", "test/hang.test.ts", 0, 1504, "test/hang.test.ts"),
    testEvent("test:fail", "test/hang.test.ts", 1, 9000, "nested"),
    testEvent("test:fail", "test/load.test.ts", 0, 80, abs("test/load.test.ts")),
    summary("test/ok.test.ts", 20),
  ]);
  assert.deepEqual(rows(table), [
    "| `test/hang.test.ts` * | 1504 |",
    "| `test/load.test.ts` * | 80 |",
    "| `test/ok.test.ts` | 20 |",
  ]);
  assert.match(table, /\* no runner summary \(the file timed out or failed to load\)/);
  assert.match(table, /lower bound that excludes tests a shared helper registers/);
  assert.match(table, /3 test files,/);
});

test("reporter: without a file-level failure, a file's top-level tests are summed, marked as a lower bound", async () => {
  // The Node 24 shape when a hanging test keeps the process alive: the failure is the test's own.
  const table = await report([
    testEvent("test:pass", "test/hang.test.ts", 0, 302, "fast"),
    testEvent("test:fail", "test/hang.test.ts", 0, 1505, "hangs"),
  ]);
  assert.deepEqual(rows(table), ["| `test/hang.test.ts` * | 1807 |"]);
});

test("reporter: a nested failure is not added to the top-level sum of a file without a summary", async () => {
  const table = await report([
    testEvent("test:pass", "test/hang.test.ts", 0, 302, "fast"),
    testEvent("test:fail", "test/hang.test.ts", 1, 9000, "nested"),
    testEvent("test:fail", "test/hang.test.ts", 0, 1505, "hangs"),
  ]);
  assert.deepEqual(rows(table), ["| `test/hang.test.ts` * | 1807 |"]);
});

test("reporter: a summary wins over the file's own tests, which are not added to it", async () => {
  const table = await report([
    testEvent("test:pass", "test/a.test.ts", 0, 40),
    testEvent("test:fail", "test/a.test.ts", 0, 60),
    summary("test/a.test.ts", 130),
  ]);
  assert.deepEqual(rows(table), ["| `test/a.test.ts` | 130 |"]);
  assert.doesNotMatch(table, NOTE);
  assert.doesNotMatch(table, /no runner summary/);
});

test("reporter: helper tests are charged to the entry file, and never listed as a file without a summary", async () => {
  const table = await report([
    testEvent("test:pass", "test/support/shared.ts", 0, 1400),
    testEvent("test:fail", "test/support/shared.ts", 0, 5),
    testEvent("test:fail", "test/hang.test.ts", 0, 1500),
    summary("test/entry.test.ts", 1450),
  ]);
  assert.deepEqual(rows(table), [
    "| `test/hang.test.ts` * | 1500 |",
    "| `test/entry.test.ts` | 1450 |",
  ]);
  assert.doesNotMatch(table, /support/);
});

test("reporter: the working directory is stripped only from the start of a path", async () => {
  const outside = `/elsewhere${process.cwd()}/test/a.test.ts`;
  const table = await report([
    { type: "test:summary", data: { file: outside, duration_ms: 7 } },
    summary("test/b.test.ts", 5),
  ]);
  assert.deepEqual(rows(table), [`| \`${outside}\` | 7 |`, "| `test/b.test.ts` | 5 |"]);
});
