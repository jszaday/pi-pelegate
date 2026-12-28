// Shared by the tests of trace-keep.ts and trace-kept.ts: a data root of its own, the real recorder as
// a writer whose timers never fire (so it writes only when a test says so), and a writer that does the
// same steps by hand, in the right order or in a wrong one, for the failing controls.
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { FakeClock } from "./fake-clock.ts";
import {
  encodeHead,
  encodeSpan,
  readTraceManifest,
  traceFileName,
} from "../../src/kinds/trace-format.ts";
import { DEFAULTS, type Settings } from "../../src/settings/schema.ts";
import {
  TRACE_MANIFEST_NAME,
  ensureTraceDirectories,
  traceDirectories,
} from "../../src/store/trace-files.ts";
import { keepTrace, type TraceKeepOptions } from "../../src/store/trace-keep.ts";
import { nodeTraceKeptFs, type TraceKeptFs } from "../../src/store/trace-kept.ts";
import { readTraceDirectory } from "../../src/store/trace-read.ts";
import { TraceRecorder } from "../../src/store/trace-recorder.ts";
import { sweepTrace } from "../../src/store/trace-sweep.ts";

export const NOW = 1_800_000_000_000;
export const A = "44444444-4444-4444-8444-444444444444";
export const B = "55555555-5555-4555-8555-555555555555";

export const nameOf = (process: string, number: number) =>
  traceFileName({ startMs: 5, pid: 6, process, number })!;

export const mode = (path: string) => statSync(path).mode & 0o7777;

export const failing = (code: string) =>
  Object.assign(new Error(`${code} at /secret/path`), { code });

export function traceWorld(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "trace-keep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataRoot = join(dir, "data");
  ensureTraceDirectories(dataRoot);
  const { root, live, kept } = traceDirectories(dataRoot);

  const settings =
    (trace: Partial<Settings["trace"]> = {}) =>
    (): Settings => ({ ...DEFAULTS, trace: { ...DEFAULTS.trace, ...trace } });

  const keep = (
    options: Partial<Omit<TraceKeepOptions, "settings" | "fs">> & {
      trace?: Partial<Settings["trace"]>;
      fs?: Partial<TraceKeptFs>;
    } = {},
  ) => {
    const { trace, fs, ...rest } = options;
    return keepTrace({
      dataRoot,
      now: () => NOW,
      wait: async () => {},
      ...rest,
      settings: settings(trace),
      fs: { ...nodeTraceKeptFs, ...fs },
    });
  };

  /** The real recorder of one process. It writes only on `flush` and `close`. */
  const writer = (process: string, trace: Partial<Settings["trace"]> = {}) => {
    const recorder = new TraceRecorder({
      dataRoot,
      process: { role: "command", startMs: 5, startUs: 0, pid: 6, process },
      settings: settings(trace),
      clock: new FakeClock(NOW),
      onExit: () => () => {},
    });
    t.after(() => recorder.close());
    const record = (count = 1) => {
      for (let i = 0; i < count; i++) recorder.start("peers.list").end("ok");
    };
    return { recorder, record, flush: () => recorder.flush() };
  };

  /** A writer by hand: the file steps of a flush, so that a test can also take them in a wrong order. */
  const handWriter = (process: string) => {
    let number = 0;
    const path = () => join(live, nameOf(process, number));
    const create = () => {
      number += 1;
      const identity = { startMs: 5, startUs: 0, pid: 6, process, role: "command" as const };
      writeFileSync(path(), encodeHead({ ...identity, open: [], lost: 0 })!, { flag: "wx" });
    };
    const span = (id: number) =>
      encodeSpan({ id, op: "peers.list", startUs: 1, durationUs: 1, outcome: "ok" })!;
    return {
      create,
      /** Into the open file, whether or not it still has a name: the text goes to `target`. */
      append: (id: number, target: string = path()) => appendFileSync(target, span(id)),
      path,
      /** Rotates and only then appends the batch that waited: the wrong order. */
      rotateThenAppend: (id: number) => {
        const old = path();
        create();
        unlinkSync(old);
        appendFileSync(path(), span(id));
      },
      /** Looks for its name and only then appends, to a new file if the name is gone: wrong too. */
      checkThenAppend: (id: number) => {
        if (!existsSync(path())) create();
        appendFileSync(path(), span(id));
      },
    };
  };

  /** The span ids of one process that a directory of trace files holds. */
  const ids = (path: string, process: string) =>
    [
      ...new Set(
        readTraceDirectory({ dir: path, settings: settings() })
          .files.filter((f) => f.id.process === process)
          .flatMap((f) => f.file.operations.map((o) => o.id)),
      ),
    ].sort((a, b) => a - b);

  const manifest = (path: string) => {
    const read = readTraceManifest(readFileSync(join(path, TRACE_MANIFEST_NAME), "utf8"));
    if (!read.ok) throw new Error(`the manifest cannot be read: ${read.reason}`);
    return read.manifest;
  };
  const manifestOf = (path: string, process: string) =>
    manifest(path).processes.find((p) => p.process === process);

  const sweep = (options: { totalMaxBytes?: number; laterMs?: number } = {}) =>
    sweepTrace({
      dataRoot,
      now: () => Date.now() + (options.laterMs ?? 0),
      settings: settings(
        options.totalMaxBytes === undefined ? {} : { totalMaxBytes: options.totalMaxBytes },
      ),
    });

  return {
    dir,
    dataRoot,
    root,
    live,
    kept,
    settings,
    keep,
    writer,
    handWriter,
    ids,
    manifest,
    manifestOf,
    sweep,
    keptNames: () => readdirSync(kept).sort(),
    liveNames: () => readdirSync(live).sort(),
  };
}

/** Runs `before` ahead of the first link, then links as usual. */
export function beforeFirstLink(before: () => void): TraceKeptFs["link"] {
  let done = false;
  return (from, to) => {
    if (!done) {
      done = true;
      before();
    }
    nodeTraceKeptFs.link(from, to);
  };
}
