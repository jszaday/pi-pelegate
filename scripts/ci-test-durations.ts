// A node:test reporter for CI only: lists the slowest test files, slowest first, so a file-level slowdown
// shows in the job summary long before it reaches the whole-file `--test-timeout`. It prints no verdict
// and asserts nothing (a timing assertion would itself flake on shared runners); the spec reporter still
// decides pass or fail. Wire it next to the spec reporter, for example through NODE_OPTIONS:
//   --test-reporter=spec --test-reporter-destination=stdout
//   --test-reporter=./scripts/ci-test-durations.ts --test-reporter-destination=<file>
// How many files to list is the `TEST_DURATIONS_TOP` environment variable (default below).

const DEFAULT_TOP = 15;

/** Markdown for the slowest `top` entries (`{ file, ms }`), slowest first, with the file count and the sum. */
export function formatDurations(
  entries: { file: string; ms: number }[],
  top = DEFAULT_TOP,
): string {
  const sorted = [...entries].sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
  const sum = sorted.reduce((acc, e) => acc + e.ms, 0);
  const lines = [
    "### Test file durations (slowest first)",
    "",
    `${sorted.length} test files, ${(sum / 1000).toFixed(1)} s summed over files (each file's top-level tests added up; files run concurrently, so wall time is lower).`,
    "",
    "| File | Duration (ms) |",
    "| --- | ---: |",
    ...sorted.slice(0, top).map((e) => `| \`${e.file}\` | ${Math.round(e.ms)} |`),
  ];
  if (sorted.length > top) lines.push("", `... and ${sorted.length - top} faster files.`);
  return lines.join("\n") + "\n";
}

/**
 * The reporter: node:test emits no event for a whole file that ran, so it sums the durations of a file's
 * top-level tests (nesting 0, which run one after another) and yields the table at the end. That sum
 * tracks the file's own time closely enough to show a threefold slowdown.
 */
export default async function* durationsReporter(
  source: AsyncIterable<{ type: string; data: any }>,
): AsyncGenerator<string> {
  const perFile = new Map<string, number>();
  for await (const event of source) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const { nesting, file, details } = event.data;
    if (nesting !== 0 || typeof file !== "string") continue;
    const name = file.replace(`${process.cwd()}/`, "");
    perFile.set(name, (perFile.get(name) ?? 0) + (details?.duration_ms ?? 0));
  }
  const entries = [...perFile].map(([file, ms]) => ({ file, ms }));
  const top = Number(process.env.TEST_DURATIONS_TOP);
  yield formatDurations(entries, Number.isInteger(top) && top > 0 ? top : DEFAULT_TOP);
}
