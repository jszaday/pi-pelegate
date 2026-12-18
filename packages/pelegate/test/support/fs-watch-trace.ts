// TEMPORARY DIAGNOSTIC (#323 macOS failure), to be dropped before merge. Records every fs.watch the
// code under test starts (start, event, error, close) and runs a control that shows which writes
// FSEvents reports on this machine.
import fs, { closeSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Hooks = { after(fn: () => unknown): void };

export interface Trace {
  lines: string[];
  push(line: string): void;
  print(title: string): void;
}

export function newTrace(): Trace {
  const t0 = performance.now();
  const lines: string[] = [];
  return {
    lines,
    push: (line) => void lines.push(`${(performance.now() - t0).toFixed(1).padStart(7)} ${line}`),
    print: (title) => console.error(`${title}\n${lines.join("\n")}`),
  };
}

const short = (p: unknown) => String(p).split(/[\\/]/).slice(-3).join("/");

/** Replaces fs.watch (named ESM imports included) with a recording wrapper for the test. */
export function traceFsWatch(t: Hooks, trace: Trace): void {
  const realWatch = fs.watch;
  let watches = 0;
  (fs as { watch: unknown }).watch = function (
    path: string,
    options: unknown,
    listener?: (e: string, n: unknown) => void,
  ) {
    const id = ++watches;
    trace.push(`watch#${id} start ${short(path)} options=${JSON.stringify(options)}`);
    const w = (realWatch as (...a: unknown[]) => fs.FSWatcher)(
      path,
      options,
      (event: string, name: unknown) => {
        trace.push(`watch#${id} event ${event} name=${String(name)} dir=${short(path)}`);
        listener?.(event, name);
      },
    );
    w.on("error", (e: NodeJS.ErrnoException) =>
      trace.push(`watch#${id} error ${e.code ?? e.message}`),
    );
    const close = w.close.bind(w);
    w.close = () => {
      trace.push(`watch#${id} close ${short(path)}`);
      close();
    };
    return w;
  };
  syncBuiltinESMExports();
  t.after(() => {
    (fs as { watch: unknown }).watch = realWatch;
    syncBuiltinESMExports();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The control: a real fs.watch on a fresh directory under the same temp root, once persistent and
 * once not. Phases: create a file; append to it with the descriptor held open (as the journal
 * writer does); close the descriptor; rewrite a file by write-and-close. Each event is recorded
 * with the phase it arrived in.
 */
export async function fsEventsControl(trace: Trace): Promise<void> {
  for (const persistent of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "pelegate-fsevents-control-"));
    let phase = "armed";
    const w = fs.watch(dir, { persistent }, (event, name) =>
      trace.push(
        `control persistent=${persistent} phase=${phase} event ${event} name=${String(name)}`,
      ),
    );
    w.on("error", (e: NodeJS.ErrnoException) =>
      trace.push(`control persistent=${persistent} error ${e.code ?? e.message}`),
    );
    trace.push(`control persistent=${persistent} start dir=${dir}`);
    try {
      await sleep(300);
      phase = "create";
      trace.push(`control persistent=${persistent} create held.log (open, kept open)`);
      const fd = openSync(join(dir, "held.log"), "a");
      writeSync(fd, "header\n");
      await sleep(300);
      phase = "append-open";
      for (let i = 0; i < 5; i++) {
        trace.push(`control persistent=${persistent} append ${i} to the open descriptor`);
        writeSync(fd, `line ${i}\n`);
        await sleep(40);
      }
      await sleep(300);
      phase = "close";
      trace.push(`control persistent=${persistent} close the descriptor`);
      closeSync(fd);
      await sleep(300);
      phase = "write-close";
      trace.push(`control persistent=${persistent} writeFileSync other.txt twice`);
      writeFileSync(join(dir, "other.txt"), "a");
      await sleep(100);
      writeFileSync(join(dir, "other.txt"), "b");
      await sleep(300);
      phase = "done";
    } finally {
      w.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
