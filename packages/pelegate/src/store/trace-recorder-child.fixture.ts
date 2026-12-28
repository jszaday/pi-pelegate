// Child process of trace-recorder.test.ts: records with the real file system and clocks. With
// `killed` it flushes with an operation open, announces "ready" and waits to be killed; with `ends`
// it finishes one operation and ends with its timer still pending.
import { writeSync } from "node:fs";
import type { Clock } from "../ports/runtime.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { TraceRecorder } from "./trace-recorder.ts";

const ARGS_INDEX = 2; // pelegate-protocol: argv[2] is the first argument after node and the script path
const [dataRoot, mode] = process.argv.slice(ARGS_INDEX) as [string, "killed" | "ends"];
const stdoutFd = 1; // pelegate-protocol: POSIX standard output, written synchronously

const clock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, delayMs) {
    // pelegate-real-time: the child exercises the real process: its timer must not keep it alive
    const timer = setTimeout(fn, delayMs);
    timer.unref();
    return { cancel: () => clearTimeout(timer) };
  },
  setInterval: () => ({ cancel() {} }),
  sleep: () => Promise.resolve(),
};

const recorder = new TraceRecorder({
  dataRoot,
  process: {
    role: "command",
    startMs: clock.now(),
    startUs: 0,
    pid: process.pid,
    process: "11111111-1111-4111-8111-111111111111",
  },
  settings: () => DEFAULTS,
  clock,
});

if (mode === "killed") {
  recorder.start("hc.terminal.read", { terminal: "t7" }).sent(1);
  await recorder.flush();
  writeSync(stdoutFd, "ready\n");
  // pelegate-real-time: keeps the process alive until the parent, which bounds the wait, kills it
  setInterval(() => {}, DEFAULTS.trace.maxAgeMs);
} else {
  recorder.start("peers.list").end("ok");
}
