// A node:test reporter for CI only: lists the slowest test files, slowest first, so a file-level slowdown
// shows in the job summary long before it reaches the whole-file `--test-timeout`. It prints no verdict
// and asserts nothing (a timing assertion would itself flake on shared runners); the spec reporter still
// decides pass or fail. Wire it next to the spec reporter, for example through NODE_OPTIONS:
//   --test-reporter=spec --test-reporter-destination=stdout
//   --test-reporter=./scripts/ci-test-durations.ts --test-reporter-destination=<file>
// How many files to list is the `TEST_DURATIONS_TOP` environment variable (default below).

const DEFAULT_TOP = 15;

/** The part of a node:test reporter event that this reporter reads. */
export interface ReporterEvent {
  type: string;
  data: {
    file?: unknown;
    name?: unknown;
    duration_ms?: unknown;
    nesting?: unknown;
    details?: { duration_ms?: unknown };
  };
}

/** A file and its duration; `partial` marks a sum of top-level tests, since the runner gave no summary. */
export interface DurationEntry {
  file: string;
  ms: number;
  partial?: boolean;
}

/** Markdown for the slowest `top` entries, slowest first, with the file count and the sum. */
export function formatDurations(entries: DurationEntry[], top = DEFAULT_TOP): string {
  const sorted = [...entries].sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
  const shown = sorted.slice(0, top);
  const sum = sorted.reduce((acc, e) => acc + e.ms, 0);
  const lines = [
    "### Test file durations (slowest first)",
    "",
    `${sorted.length} test ${sorted.length === 1 ? "file" : "files"}, ${(sum / 1000).toFixed(1)} s summed over files (files run concurrently, so wall time is lower).`,
    "",
    "| File | Duration (ms) |",
    "| --- | ---: |",
    ...shown.map((e) => `| \`${e.file}\`${e.partial ? " *" : ""} | ${Math.round(e.ms)} |`),
  ];
  if (sorted.length > top) {
    const rest = sorted.length - top;
    lines.push("", `... and ${rest} faster ${rest === 1 ? "file" : "files"}.`);
  }
  if (shown.some((e) => e.partial))
    lines.push(
      "",
      "\\* no runner summary (the file timed out or failed to load): its file-level failure, or else the sum of its top-level tests. A lower bound that excludes tests a shared helper registers.",
    );
  return lines.join("\n") + "\n";
}

/** `TEST_DURATIONS_TOP` as a positive integer, or the default when it is unset or not one. */
export function parseTop(value: string | undefined): number {
  const top = Number(value);
  return value !== undefined && Number.isInteger(top) && top > 0 ? top : DEFAULT_TOP;
}

/** What the project's test files are called; only those are listed when the runner gave no summary. */
const TEST_FILE = /\.test\.[cm]?[jt]s$/;

/**
 * The reporter. The runner ends a test file with a `test:summary` event that names the file it was asked
 * to run (the entry file) and its duration; the table uses that, because a test's own `file` is where it
 * was registered, so tests that a shared helper registers (test/support/bench-smoke.ts) would otherwise be
 * charged to the helper. The final summary of the whole run has no `file` and is skipped.
 *
 * A file that never finishes normally can get no summary. Observed with `--test-timeout`: on Node 22.19 a
 * file that times out and a file that fails to load, on Node 24 a file that fails to load, and a file
 * whose hanging test keeps the process alive (the run then never ends); a file with a never-settling test
 * and no live handle gets one on both versions. Those are the files the table exists to show, so a test
 * file without a summary is listed anyway, marked in the table as a lower bound:
 * - Node 22.19 reports a timeout or load error as one top-level failure named after the file (its
 *   duration spans the file, so the file's finished tests are not added to it); that duration is used.
 * - Otherwise the durations of its top-level tests are summed.
 * Only `*.test.*` files take part, so a helper is never listed, and tests a helper registers in such a
 * file are not counted.
 */
export default async function* durationsReporter(
  source: AsyncIterable<ReporterEvent>,
): AsyncGenerator<string> {
  const summarized = new Map<string, number>();
  const topLevel = new Map<string, number>();
  const fileLevel = new Map<string, number>();
  const relative = (file: string): string => {
    const prefix = `${process.cwd()}/`;
    return file.startsWith(prefix) ? file.slice(prefix.length) : file;
  };
  for await (const event of source) {
    const { file, name: testName, duration_ms: summaryMs, nesting, details } = event.data;
    if (typeof file !== "string") continue;
    const name = relative(file);
    if (event.type === "test:summary") {
      if (typeof summaryMs === "number")
        summarized.set(name, (summarized.get(name) ?? 0) + summaryMs);
    } else if (event.type === "test:pass" || event.type === "test:fail") {
      const ms = details?.duration_ms;
      if (nesting !== 0 || typeof ms !== "number" || !TEST_FILE.test(name)) continue;
      if (event.type === "test:fail" && typeof testName === "string" && relative(testName) === name)
        fileLevel.set(name, Math.max(fileLevel.get(name) ?? 0, ms));
      else topLevel.set(name, (topLevel.get(name) ?? 0) + ms);
    }
  }
  const entries: DurationEntry[] = [...summarized].map(([file, ms]) => ({ file, ms }));
  for (const file of new Set([...topLevel.keys(), ...fileLevel.keys()]))
    if (!summarized.has(file))
      entries.push({ file, ms: fileLevel.get(file) ?? topLevel.get(file) ?? 0, partial: true });
  yield formatDurations(entries, parseTop(process.env.TEST_DURATIONS_TOP));
}
