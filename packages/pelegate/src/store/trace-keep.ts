// Keeping a window (docs/design-trace.md, section 3): hard links to the live files in a directory of
// their own, with a manifest of what was kept and what was lost. It needs no help from any writer.
//
// - A temporary directory gets links to the live files, oldest first, until a listing brings nothing
//   new or `trace.keepPasses` listings are done. After a little more than one flush interval one more
//   listing links the files of processes that started meanwhile. Then the manifest, then the rename.
// - A listed file that vanished before its link is recorded as vanished.
// - Hard links only: a copy would not get what a stopped writer appends later.
// - `trace.keptMax` needs no lock, which a killed keeper could leave behind: the windows are counted
//   before keeping and again after the rename, and a keeper that finds too many removes its own. The
//   later of two renames counts both, so the limit holds once both have returned. Both may then give
//   up, which loses nothing that was kept before. A keeper killed between its rename and its second
//   count leaves a window beyond the limit; it is listed, and further keeping is refused.
// - Nothing is thrown. A refusal states its cause and the action, without a path, and leaves no
//   temporary directory.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { encodeManifest, parseTraceFileName } from "../kinds/trace-format.ts";
import type { TraceFileId, TraceGap, TraceManifestProcess } from "../ports/trace.ts";
import type { Settings } from "../settings/schema.ts";
import { isNotFound } from "./paths.ts";
import {
  TRACE_MANIFEST_NAME,
  ensureTraceDirectories,
  traceDirectories,
  traceTemporaryName,
} from "./trace-files.ts";
import {
  keptWindowNames,
  nodeTraceKeptFs,
  removeTraceWindow,
  traceKeptName,
  type TraceKeptFs,
} from "./trace-kept.ts";
import { listTraceFiles } from "./trace-read.ts";

export type TraceKeepRefusal =
  /** The trace directories cannot be private directories of this user. */
  | "directory"
  /** There are `trace.keptMax` windows. */
  | "limit"
  /** There is no file to keep. */
  | "empty"
  | "no-hard-links"
  | "aborted"
  /** The window was removed while it was put together. */
  | "cleared"
  | "failed";

export type TraceKeepResult =
  | {
      ok: true;
      name: string;
      path: string;
      processes: number;
      files: number;
      /** Listed files that vanished before their link. */
      vanished: number;
    }
  | { ok: false; reason: TraceKeepRefusal; cause: string; action: string };

export interface TraceKeepOptions {
  dataRoot: string;
  settings: () => Settings;
  /** Wall-clock milliseconds. */
  now: () => number;
  /** Waits `ms`, and rejects when `signal` aborts. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  fs?: TraceKeptFs;
}

/** What a file system says that has no hard links, or no more of them for a file. */
const NO_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EMLINK"]);

const nodeWait = (ms: number, signal?: AbortSignal): Promise<void> =>
  delay(ms, undefined, { signal });

class Refused extends Error {
  readonly reason: TraceKeepRefusal;
  readonly action: string;
  constructor(reason: TraceKeepRefusal, cause: string, action: string) {
    super(cause);
    this.reason = reason;
    this.action = action;
  }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "unknown error";

const RUN_AGAIN = "Run `pelegate trace keep` again";
const CHECK_DISK =
  "Check free space and permissions under the data root's trace directory, then keep again";

const full = (keptMax: number, cause: string): Refused =>
  new Refused(
    "limit",
    `${cause} (trace.keptMax = ${keptMax}); no kept window is deleted for a new one`,
    "Export what you need, then run `pelegate trace clear`, or raise trace.keptMax",
  );

/** Each process of the window with its files, vanished files and the numbers that neither names. */
function manifestProcesses(
  linked: readonly TraceFileId[],
  vanished: readonly TraceFileId[],
): TraceManifestProcess[] {
  const processes = new Map<string, TraceManifestProcess>();
  const of = ({ startMs, pid, process }: TraceFileId) => {
    const key = `${startMs}-${pid}-${process}`;
    let entry = processes.get(key);
    if (!entry)
      processes.set(key, (entry = { startMs, pid, process, files: [], vanished: [], gaps: [] }));
    return entry;
  };
  for (const id of linked) of(id).files.push(id.number);
  for (const id of vanished) of(id).vanished.push(id.number);
  for (const entry of processes.values()) {
    entry.files.sort((a, b) => a - b);
    entry.vanished.sort((a, b) => a - b);
    const seen = [...entry.files, ...entry.vanished].sort((a, b) => a - b);
    const gaps: TraceGap[] = [];
    for (let i = 1; i < seen.length; i++)
      if (seen[i]! > seen[i - 1]! + 1) gaps.push({ from: seen[i - 1]! + 1, to: seen[i]! - 1 });
    entry.gaps = gaps;
  }
  return [...processes.values()];
}

/** Whether nothing is at `path` any more; false when that cannot be told. */
function isGone(fs: TraceKeptFs, path: string): boolean {
  try {
    fs.lstat(path);
    return false;
  } catch (error) {
    return isNotFound(error);
  }
}

export async function keepTrace(options: TraceKeepOptions): Promise<TraceKeepResult> {
  const fs = options.fs ?? nodeTraceKeptFs;
  const { signal } = options;
  const { keptMax, keepPasses, keepMarginMs, flushMs } = options.settings().trace;
  const { live, kept } = traceDirectories(options.dataRoot);
  /** The directory to remove when keeping does not succeed. */
  let own: string | undefined;

  const nothing = () =>
    new Refused(
      "empty",
      "There is no trace file to keep",
      "Set trace.enabled to true and keep again after agents have run",
    );
  const stopIfAborted = () => {
    if (signal?.aborted) throw new Refused("aborted", "Keeping was aborted", RUN_AGAIN);
  };

  try {
    stopIfAborted();
    // Nothing was ever recorded here: refuse before any directory is made.
    if (isGone(fs, live)) throw nothing();
    try {
      ensureTraceDirectories(options.dataRoot);
    } catch (error) {
      throw new Refused(
        "directory",
        `The trace directories cannot be used (${codeOf(error)})`,
        "Make trace, trace/live and trace/kept under the data root directories that only you can read",
      );
    }
    if (keptWindowNames(fs, kept).length >= keptMax)
      throw full(keptMax, "The most windows that may be kept are there already");

    const temporary = join(kept, traceTemporaryName(randomUUID()));
    fs.mkdir(temporary);
    own = temporary;
    fs.private(temporary);

    const listed = new Set<string>();
    const linked: TraceFileId[] = [];
    const vanished: TraceFileId[] = [];

    const link = (from: string, name: string, id: TraceFileId) => {
      try {
        fs.link(from, join(temporary, name));
        linked.push(id);
      } catch (error) {
        const code = codeOf(error);
        if (NO_LINK_CODES.has(code))
          throw new Refused(
            "no-hard-links",
            `The file system of the data root refuses hard links (${code}), which keeping needs`,
            "Export the live window with `pelegate trace export <file>`, which still works",
          );
        if (!isNotFound(error)) throw error;
        // Gone is either the file or the directory that the link was to go into.
        fs.lstat(temporary);
        vanished.push(id);
      }
    };

    /** Lists the live directory once and links what is new; returns how much was new. */
    const pass = (): number => {
      const { files, unused } = listTraceFiles(live, fs);
      let fresh = 0;
      for (const { name, reason } of unused) {
        const id = parseTraceFileName(name);
        if (!id || listed.has(name)) continue;
        if (reason === "unreadable")
          throw new Refused("failed", "A live trace file cannot be examined", CHECK_DISK);
        if (reason !== "vanished") continue; // not a trace file of this user
        listed.add(name);
        vanished.push(id);
        fresh += 1;
      }
      for (const { name, path, id } of files) {
        if (listed.has(name)) continue;
        listed.add(name);
        fresh += 1;
        link(path, name, id);
      }
      return fresh;
    };

    for (let listing = 0; listing < keepPasses; listing++) {
      stopIfAborted();
      if (pass() === 0) break;
    }
    if (listed.size === 0) throw nothing();

    try {
      await (options.wait ?? nodeWait)(flushMs + keepMarginMs, signal);
    } catch (error) {
      stopIfAborted();
      throw error;
    }
    stopIfAborted();
    pass();
    if (linked.length === 0)
      throw new Refused("empty", "Every live file vanished before it could be linked", RUN_AGAIN);
    const keptMs = options.now();
    const processes = manifestProcesses(linked, vanished);
    const manifest = encodeManifest({ keptMs, processes });
    if (manifest === undefined)
      throw new Refused("failed", "The manifest cannot be written for this time", CHECK_DISK);
    fs.writeNew(join(temporary, TRACE_MANIFEST_NAME), manifest);

    const name = traceKeptName(keptMs, randomUUID());
    const path = join(kept, name);
    fs.rename(temporary, path);
    own = path;
    if (keptWindowNames(fs, kept).length > keptMax) {
      // Back to a temporary name first, so that a half-removed window is never listed.
      fs.rename(path, temporary);
      own = temporary;
      // The other one may have the place, or may give up as well.
      throw new Refused(
        "limit",
        `Another keeping ran at the same time, and there is no room for both windows (trace.keptMax = ${keptMax}); no kept window is deleted for a new one`,
        `${RUN_AGAIN}; if it is refused at the limit then, export what you need and run \`pelegate trace clear\`, or raise trace.keptMax`,
      );
    }
    own = undefined;
    return {
      ok: true,
      name,
      path,
      processes: processes.length,
      files: linked.length,
      vanished: vanished.length,
    };
  } catch (error) {
    let refused: Refused;
    // A clearing renames the directory away, and then any step can fail, with more than one code.
    if (own !== undefined && isGone(fs, own))
      refused = new Refused(
        "cleared",
        "The window was removed while it was put together, as `trace clear` does",
        RUN_AGAIN,
      );
    else if (error instanceof Refused) refused = error;
    else refused = new Refused("failed", `Keeping failed (${codeOf(error)})`, CHECK_DISK);
    let { message } = refused;
    if (own !== undefined && removeTraceWindow(fs, own, "temporary").length > 0)
      message +=
        "; a directory remains under trace/kept, which the sweep removes after trace.maxAgeMs if it is a temporary one";
    return { ok: false, reason: refused.reason, cause: message, action: refused.action };
  }
}
