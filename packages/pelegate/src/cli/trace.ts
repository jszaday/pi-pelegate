// The `trace` commands (docs/design-trace.md, section 7): what is recorded, keeping a window, the export
// for Perfetto and clearing. They work on the files alone, without a session or hc. main.ts passes in
// the store's functions and the converter, which this layer may not import; the settings are loaded here.
//
// Every refusal names its cause and the action, as the service outcomes of the other commands do.

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  linkSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Outcome, ServiceErrorCode } from "../ports/services.ts";
import type {
  TraceFile,
  TraceFileId,
  TraceFileRead,
  TraceManifest,
  TraceManifestRead,
  TraceRefusal,
} from "../ports/trace.ts";
import type { Settings } from "../settings/schema.ts";
import { fileReaders, loadSettings, piSettingsPaths } from "../settings/sources.ts";
import type { OutputMode, TraceCommand } from "./args.ts";
import { renderOutcome } from "./format.ts";
import { EXIT_OK, EXIT_SERVICE } from "./run.ts";

const EXPORT_MODE = 0o600; // pelegate-protocol: owner-only file mode
/** Of the file that an export is written to first; docs/usage.md names it. */
const TEMPORARY_PREFIX = ".pelegate-trace-export-";
const BYTES_PER_KIB = 1024; // pelegate-protocol: unit conversion
const US_PER_MS = 1000; // pelegate-protocol: microseconds in a millisecond

interface StoreOptions {
  dataRoot: string;
  settings: () => Settings;
}

interface Refusal {
  ok: false;
  cause: string;
  action: string;
}

/** A directory of trace files as the store reads it. */
interface DirectoryRead {
  files: readonly { id: TraceFileId; size: number; file: TraceFile; truncated: boolean }[];
  unused: readonly { name: string; reason: string }[];
}

interface KeptWindow {
  name: string;
  path: string;
  keptMs: number;
  sizeBytes: number;
  files: number;
  processes: number;
  manifest?: TraceManifest;
  problem?: { cause: string; action: string };
}

/** The functions of the store and the converter that the commands use. */
export interface TraceTools {
  traceDirectories(dataRoot: string): { root: string; live: string };
  readTraceDirectory(options: { dir: string; settings: () => Settings }): DirectoryRead;
  listKeptTraces(options: StoreOptions): { ok: true; windows: KeptWindow[] } | Refusal;
  keepTrace(options: StoreOptions & { now: () => number; signal?: AbortSignal }): Promise<
    | {
        ok: true;
        name: string;
        path: string;
        processes: number;
        files: number;
        vanished: number;
      }
    | (Refusal & { reason: string })
  >;
  clearTrace(options: { dataRoot: string }): {
    ok: boolean;
    liveFiles: number;
    keptWindows: number;
    temporary: number;
    left: readonly { name: string; cause: string }[];
    action?: string;
  };
  exportTrace(input: {
    files: readonly { number: number; read: TraceFileRead }[];
    manifest?: TraceManifestRead;
    unreadable?: number;
    sameBootWithinMs: number;
  }): { trace: unknown; notices: string[] };
}

export interface TraceCommandInput {
  command: TraceCommand;
  output: OutputMode;
  dataRoot: string;
  agentDir: string;
  cwd: string;
  tools: TraceTools;
  now: () => number;
  /** Aborts a `keep` that waits. */
  signal?: AbortSignal;
  exportFs?: TraceExportFs;
  out(text: string): void;
  err(text: string): void;
}

export interface TraceStatus {
  /** `trace.enabled` in this user's settings. */
  enabled: boolean;
  directory: string;
  live: {
    files: number;
    sizeBytes: number;
    processes: number;
    /** Operations that could not be written. */
    lost: number;
    /** The first and the last moment that the files say anything about, by wall clock. */
    fromMs?: number;
    toMs?: number;
    /** Entries that are not used, by reason. */
    unused: Record<string, number>;
  };
  kept: Omit<KeptWindow, "manifest">[];
}

export interface TraceKept {
  name: string;
  directory: string;
  processes: number;
  files: number;
  /** Files that were deleted before they could be kept. */
  vanished: number;
}

export interface TraceExported {
  file: string;
  sizeBytes: number;
  processes: number;
  /** What the trace lacks or cannot say. */
  notices: string[];
  /** What the file still shows to whoever gets it. */
  shows: string;
}

export interface TraceClearedCounts {
  liveFiles: number;
  keptWindows: number;
  temporary: number;
}

const SHOWS =
  "It holds no ids, process ids, paths, labels or clock times. It still shows how many agents ran and when they worked, relative to each other.";

const refuse = (
  code: ServiceErrorCode,
  message: string,
  action: string,
  detail?: Record<string, unknown>,
): Outcome<never> => ({
  ok: false,
  error: { code, message, action, ...(detail ? { detail } : {}) },
});

const sentence = (text: string): string => (text.endsWith(".") ? text : `${text}.`);

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "unknown error";

/** Reads a directory, or refuses when it is no directory or cannot be listed. */
function read(input: TraceCommandInput, settings: Settings, dir: string): Outcome<DirectoryRead> {
  try {
    return {
      ok: true,
      value: input.tools.readTraceDirectory({ dir, settings: () => settings }),
    };
  } catch (error) {
    return refuse(
      "io",
      `The trace files in ${dir} cannot be listed (${codeOf(error)}).`,
      "Make it a directory of yours that only you can read (a symbolic link is not followed), then run the command again.",
    );
  }
}

function windows(input: TraceCommandInput, settings: Settings): Outcome<KeptWindow[]> {
  const { dataRoot, tools } = input;
  const listed = tools.listKeptTraces({ dataRoot, settings: () => settings });
  if (listed.ok) return { ok: true, value: listed.windows };
  return refuse("io", sentence(listed.cause), sentence(listed.action));
}

const processesOf = (files: DirectoryRead["files"]): number =>
  new Set(files.map((file) => file.id.process)).size;

/** Wall-clock times of everything in one file that has a time. */
function timesOf({ head, operations, clocks }: TraceFile): number[] {
  const last = clocks.at(-1);
  const offsetMs = last
    ? last.wallMs - last.monotonicUs / US_PER_MS
    : head.startMs - head.startUs / US_PER_MS;
  return [
    ...clocks.map((clock) => clock.wallMs),
    ...operations.flatMap((op) => {
      const start = op.startUs / US_PER_MS + offsetMs;
      return op.kind === "open" ? [start] : [start, start + op.durationUs / US_PER_MS];
    }),
  ];
}

function status(input: TraceCommandInput, settings: Settings): Outcome<TraceStatus> {
  const { root, live } = input.tools.traceDirectories(input.dataRoot);
  const found = read(input, settings, live);
  if (!found.ok) return found;
  const kept = windows(input, settings);
  if (!kept.ok) return kept;
  const { files } = found.value;
  const unused: Record<string, number> = {};
  for (const { reason } of found.value.unused) unused[reason] = (unused[reason] ?? 0) + 1;
  const lost = new Map<string, number>();
  let from = Infinity;
  let to = -Infinity;
  let sizeBytes = 0;
  for (const { id, size, file } of files) {
    sizeBytes += size;
    for (const count of [file.head.lost, ...file.clocks.map((clock) => clock.lost)])
      lost.set(id.process, Math.max(lost.get(id.process) ?? 0, count));
    for (const time of timesOf(file)) {
      from = Math.min(from, time);
      to = Math.max(to, time);
    }
  }
  return {
    ok: true,
    value: {
      enabled: settings.trace.enabled,
      directory: root,
      live: {
        files: files.length,
        sizeBytes,
        processes: processesOf(files),
        lost: [...lost.values()].reduce((sum, count) => sum + count, 0),
        ...(from <= to ? { fromMs: Math.round(from), toMs: Math.round(to) } : {}),
        unused,
      },
      kept: kept.value.map(({ name, path, keptMs, sizeBytes, files, processes, problem }) => ({
        name,
        path,
        keptMs,
        sizeBytes,
        files,
        processes,
        ...(problem ? { problem } : {}),
      })),
    },
  };
}

const KEEP_CODES: Readonly<Record<string, ServiceErrorCode>> = {
  limit: "capacity",
  empty: "not_found",
  aborted: "aborted",
};

async function keep(input: TraceCommandInput, settings: Settings): Promise<Outcome<TraceKept>> {
  const { dataRoot, tools, now, signal } = input;
  const kept = await tools.keepTrace({
    dataRoot,
    settings: () => settings,
    now,
    ...(signal ? { signal } : {}),
  });
  if (!kept.ok)
    return refuse(KEEP_CODES[kept.reason] ?? "io", sentence(kept.cause), sentence(kept.action));
  const { name, path, processes, files, vanished } = kept;
  return { ok: true, value: { name, directory: path, processes, files, vanished } };
}

/** The file calls of an export that a test makes fail. */
export interface TraceExportFs {
  write(fd: number, text: string): void;
  link(from: string, to: string): void;
}

const nodeExportFs: TraceExportFs = { write: writeFileSync, link: linkSync };

const exists = (file: string): Outcome<never> =>
  refuse(
    "invalid_request",
    `${file} exists already, and an export does not overwrite a file.`,
    "Choose another name, or delete that file first.",
  );

/** The refusal when something is at `file`; undefined when nothing is, or that cannot be told. */
function taken(file: string): Outcome<never> | undefined {
  try {
    return lstatSync(file).isDirectory()
      ? refuse("invalid_request", `${file} is a directory.`, "Choose another name for the file.")
      : exists(file);
  } catch {
    return undefined; // creating it says what is wrong
  }
}

/** Creates `path`, which must not exist, and removes it when it cannot be written whole. */
function writeNew(path: string, file: string, text: string, fs: TraceExportFs): Outcome<true> {
  let fd: number;
  try {
    fd = openSync(path, "wx", EXPORT_MODE);
  } catch (error) {
    const code = codeOf(error);
    if (code === "EEXIST") return exists(file);
    return refuse(
      "io",
      `${file} cannot be created (${code}).`,
      code === "ENOENT" || code === "ENOTDIR"
        ? "Create its directory first, or choose another one."
        : "Choose a directory that you can write to.",
    );
  }
  try {
    try {
      fchmodSync(fd, EXPORT_MODE); // the umask may have taken bits away
      fs.write(fd, text);
    } finally {
      closeSync(fd);
    }
    return { ok: true, value: true };
  } catch (error) {
    let rest = "";
    try {
      unlinkSync(path);
    } catch {
      rest = ` A part of it is left in ${path}.`;
    }
    return refuse(
      "io",
      `${file} could not be written (${codeOf(error)}).${rest}`,
      "Check the free space there, then export again.",
    );
  }
}

/**
 * Leaves the whole file or none, and never overwrites one: the text goes into a temporary file beside
 * it, which then gets the name by a hard link, and that fails when the name is taken. A process that is
 * killed outright leaves only the temporary file. Nothing here waits, so SIGINT and SIGTERM, which
 * main.ts handles, take effect after it. Without hard links the file itself is written; only then can
 * an outright kill leave a part under the name.
 */
function writeExport(file: string, text: string, fs: TraceExportFs): Outcome<true> {
  const refusal = taken(file);
  if (refusal) return refusal;
  const temporary = join(dirname(file), `${TEMPORARY_PREFIX}${randomUUID()}.tmp`);
  const written = writeNew(temporary, file, text, fs);
  if (!written.ok) return written;
  try {
    fs.link(temporary, file);
    return written;
  } catch (error) {
    if (codeOf(error) === "EEXIST") return taken(file) ?? exists(file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // Its name says what it is, and the export itself is not affected.
    }
  }
  return writeNew(file, file, text, fs);
}

const isRefusal = (reason: string): reason is TraceRefusal =>
  reason === "version" || reason === "invalid";

function exportWindow(
  input: TraceCommandInput,
  settings: Settings,
  command: Extract<TraceCommand, { action: "export" }>,
): Outcome<TraceExported> {
  const { tools, cwd } = input;
  let dir = tools.traceDirectories(input.dataRoot).live;
  let window: KeptWindow | undefined;
  if (command.from !== undefined) {
    const { from } = command;
    const kept = windows(input, settings);
    if (!kept.ok) return kept;
    window = kept.value.find((one) => one.name === from || one.path === resolve(cwd, from));
    if (!window)
      return refuse(
        "not_found",
        `There is no kept window ${JSON.stringify(from)}.`,
        "Run `pelegate trace status` to list the kept windows, or leave out --from to export what is recorded now.",
      );
    dir = window.path;
  }
  const found = read(input, settings, dir);
  if (!found.ok) return found;
  const { files, unused } = found.value;
  const refused = unused.flatMap(({ reason }) => (isRefusal(reason) ? [reason] : []));
  const count = (reasons: readonly string[]) =>
    unused.filter(({ reason }) => reasons.includes(reason)).length;
  const { trace, notices } = tools.exportTrace({
    files: [
      ...files.map(({ id, file }) => ({ number: id.number, read: { ok: true as const, file } })),
      ...refused.map((reason) => ({ number: 0, read: { ok: false as const, reason } })),
    ],
    ...(window?.manifest ? { manifest: { ok: true, manifest: window.manifest } } : {}),
    unreadable: count(["unreadable", "not-regular", "other-user"]),
    sameBootWithinMs: settings.trace.bootToleranceMs,
  });
  if (window?.problem)
    notices.push(
      `${window.problem.cause}, so files lost while it was kept are not reported. ${sentence(window.problem.action)}`,
    );
  const vanished = count(["vanished"]);
  if (vanished > 0)
    notices.push(
      `${vanished} file(s) were deleted while the window was read: run \`pelegate trace keep\` first and export what it kept.`,
    );
  const cut = files.filter((file) => file.truncated).length;
  if (cut > 0)
    notices.push(
      `${cut} file(s) are larger than trace.readMaxBytes and were read up to that size: raise it and export again.`,
    );
  if (files.length === 0)
    return refuse(
      "not_found",
      ["There is no trace file to export, so nothing was written.", ...notices].join(" "),
      settings.trace.enabled
        ? "Start a new session, run an agent, then export again."
        : "Set trace.enabled to true in your settings, start a new session, run an agent, then export again.",
    );
  const file = resolve(cwd, command.file);
  const text = `${JSON.stringify(trace)}\n`;
  const written = writeExport(file, text, input.exportFs ?? nodeExportFs);
  if (!written.ok) return written;
  return {
    ok: true,
    value: {
      file,
      sizeBytes: Buffer.byteLength(text),
      processes: processesOf(files),
      notices,
      shows: SHOWS,
    },
  };
}

function clear(input: TraceCommandInput): Outcome<TraceClearedCounts> {
  const cleared = input.tools.clearTrace({ dataRoot: input.dataRoot });
  const { liveFiles, keptWindows, temporary, left } = cleared;
  const counts = { liveFiles, keptWindows, temporary };
  if (cleared.ok) return { ok: true, value: counts };
  return refuse(
    "io",
    `${clearedText(counts)} Not deleted: ${left.map(({ name, cause }) => `${name} (${cause})`).join("; ")}.`,
    sentence(cleared.action ?? "Check the trace directory under the data root"),
    { ...counts, left },
  );
}

// ---- Text ----

const kib = (bytes: number): string => `${Math.ceil(bytes / BYTES_PER_KIB)} KiB`;
const at = (ms: number): string => new Date(ms).toISOString();

function statusText({ enabled, directory, live, kept }: TraceStatus): string {
  const unused = Object.entries(live.unused);
  return [
    enabled
      ? "Recording: on, for each session that starts with these settings and its agents."
      : "Recording: off. Set trace.enabled to true in your settings and start a new session to record.",
    `Directory: ${directory}`,
    `Live files: ${live.files}, ${kib(live.sizeBytes)}, from ${live.processes} process(es)`,
    `Time covered: ${live.fromMs === undefined ? "none" : `${at(live.fromMs)} to ${at(live.toMs!)}`}`,
    `Lost operations: ${live.lost}${live.lost > 0 ? " (they could not be written in time: check the disk that holds the data root)" : ""}`,
    ...(unused.length > 0
      ? [`Entries not used: ${unused.map(([reason, count]) => `${count} ${reason}`).join(", ")}`]
      : []),
    kept.length === 0 ? "Kept windows: none" : `Kept windows (${kept.length}):`,
    ...kept.map(
      (w) =>
        `- ${w.name}: kept ${at(w.keptMs)}, ${w.files} file(s), ${kib(w.sizeBytes)}, ${w.processes} process(es)` +
        (w.problem ? `. ${w.problem.cause}. ${w.problem.action}` : ""),
    ),
  ].join("\n");
}

const keptText = (k: TraceKept): string =>
  [
    `Kept ${k.files} file(s) of ${k.processes} process(es) in ${k.directory}`,
    ...(k.vanished > 0
      ? [
          `${k.vanished} older file(s) were deleted before they could be kept, so the window is shorter.`,
        ]
      : []),
    `Export it with \`pelegate trace export <file> --from ${k.name}\`. It is not made to be shared; the export is.`,
  ].join("\n");

const exportedText = (e: TraceExported): string =>
  [
    `Wrote ${e.file} (${kib(e.sizeBytes)}, ${e.processes} process(es)). Open it in https://ui.perfetto.dev.`,
    e.shows,
    ...e.notices.map((notice) => `Note: ${notice}`),
  ].join("\n");

const clearedText = (c: TraceClearedCounts): string =>
  `Deleted ${c.liveFiles} live file(s), ${c.keptWindows} kept window(s) and ${c.temporary} unfinished one(s).`;

/** Runs one trace command and returns its exit code. */
export async function runTrace(input: TraceCommandInput): Promise<number> {
  const { command, output, agentDir, cwd } = input;
  // A project cannot set trace.*, so its file does not matter here.
  const { settings, issues } = loadSettings(
    fileReaders({ ...piSettingsPaths(agentDir, cwd), isProjectTrusted: () => false }),
  );
  for (const issue of issues)
    if (issue.layer !== "project")
      input.err(`warn: settings ${issue.key} (${issue.layer}): ${issue.message}`);

  const print = <V>(outcome: Outcome<V>, text: (value: V) => string): number => {
    const { stdout, stderr } = renderOutcome(outcome, output, text);
    if (stdout !== undefined) input.out(stdout);
    if (stderr !== undefined) input.err(stderr);
    return outcome.ok ? EXIT_OK : EXIT_SERVICE;
  };
  switch (command.action) {
    case "status":
      return print(status(input, settings), statusText);
    case "keep":
      return print(await keep(input, settings), keptText);
    case "export":
      return print(exportWindow(input, settings, command), exportedText);
    case "clear":
      return print(clear(input), clearedText);
  }
}
