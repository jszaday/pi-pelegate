// Child process of trace-keep-process.test.ts: records numbered spans with the real recorder into
// small files. Its timers never fire, so it writes only when the parent asks, and it rotates often.
// - "round": records spans, writes them, and records some more that stay in memory.
// - "flush": writes what is in memory.
// Each answer states the last span number and the number of the current file.
import { readdirSync } from "node:fs";
import { parseTraceFileName } from "../kinds/trace-format.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { traceDirectories } from "./trace-files.ts";
import { TraceRecorder } from "./trace-recorder.ts";

const ARGS_INDEX = 2; // pelegate-protocol: argv[2] is the first argument after node and the script path
const [dataRoot, uuid] = process.argv.slice(ARGS_INDEX) as [string, string];
const START_MS = 5; // pelegate-protocol: any start time serves a test's file names
const WRITTEN = 12; // pelegate-protocol: spans that a round writes
const HELD = 5; // pelegate-protocol: spans that a round leaves in memory
const FILE_BYTES = 1024; // pelegate-protocol: the small file of this test, filled by one round

const recorder = new TraceRecorder({
  dataRoot,
  process: { role: "command", startMs: START_MS, startUs: 0, pid: process.pid, process: uuid },
  settings: () => ({ ...DEFAULTS, trace: { ...DEFAULTS.trace, fileMaxBytes: FILE_BYTES } }),
  clock: {
    now: () => Date.now(),
    setTimeout: () => ({ cancel() {} }),
    setInterval: () => ({ cancel() {} }),
    sleep: () => Promise.resolve(),
  },
});

let last = 0;
const record = (count: number) => {
  for (let i = 0; i < count; i++) {
    recorder.start("peers.list").end("ok");
    last += 1;
  }
};

const fileNumber = () =>
  Math.max(
    ...readdirSync(traceDirectories(dataRoot).live).map((name) => {
      const id = parseTraceFileName(name);
      return id?.process === uuid ? id.number : 0;
    }),
  );

async function answer(command: string): Promise<void> {
  if (command === "round") record(WRITTEN);
  await recorder.flush();
  if (command === "round") record(HELD);
  process.send!({ last, file: fileNumber() });
}

let queue = Promise.resolve();
process.on("message", (command: string) => {
  queue = queue.then(() => answer(command));
});
process.send!({ last, file: fileNumber() });
