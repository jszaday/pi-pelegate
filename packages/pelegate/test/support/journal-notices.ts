// Test helpers for the journal's writer side: read back what a notifier wrote, and a file-system
// port that records calls and fails on demand.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFrame, parseJsonObject, parseSegmentName } from "../../src/journal/format.ts";
import { nodeJournalFs, type JournalFs } from "../../src/journal/fs.ts";
import { parseNotice, type ParsedNotice } from "../../src/journal/notice.ts";

export const FRAME_MAX = 4096;

export interface ReadSeries {
  host: string;
  series: string;
  /** Segment numbers present, ascending. */
  segments: number[];
  /** Every notice of every segment in order, headers skipped. */
  notices: ParsedNotice[];
  /** Bytes after the last complete frame of the last segment (a torn tail). */
  tornBytes: number;
}

/** Every series under `<dataRoot>/journal/<epoch>/<host>/<series>`, read frame by frame. */
export function readJournal(dataRoot: string): ReadSeries[] {
  const journal = join(dataRoot, "journal");
  if (!existsSync(join(journal, "format.json"))) return [];
  const { epoch } = JSON.parse(readFileSync(join(journal, "format.json"), "utf8")) as {
    epoch: string;
  };
  const out: ReadSeries[] = [];
  const epochDir = join(journal, epoch);
  for (const host of existsSync(epochDir) ? readdirSync(epochDir) : []) {
    for (const series of readdirSync(join(epochDir, host))) {
      const dir = join(epochDir, host, series);
      const segments = readdirSync(dir)
        .map((name) => parseSegmentName(name))
        .filter((n): n is number => n !== undefined)
        .sort((a, b) => a - b);
      const notices: ParsedNotice[] = [];
      let tornBytes = 0;
      for (const n of segments) {
        const bytes = readFileSync(join(dir, `${String(n).padStart(12, "0")}.seg`));
        let offset = 0;
        let first = true;
        for (;;) {
          const frame = decodeFrame(bytes, offset, FRAME_MAX);
          if (frame.kind !== "frame") {
            tornBytes = n === segments[segments.length - 1] ? bytes.length - offset : 0;
            break;
          }
          offset = frame.next;
          if (first) {
            first = false;
            continue;
          }
          const body = parseJsonObject(frame.body);
          notices.push(body ? parseNotice(body) : { kind: "unknown" });
        }
      }
      out.push({ host, series, segments, notices, tornBytes });
    }
  }
  return out;
}

export function readRegistry(dataRoot: string): Record<string, unknown>[] {
  const root = join(dataRoot, "journal", "registry");
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((host) =>
    readdirSync(join(root, host))
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(readFileSync(join(root, host, name), "utf8")) as Record<string, unknown>,
      ),
  );
}

export interface FaultyFs extends JournalFs {
  /** Every call since the last `reset()`, as `method`. */
  calls: string[];
  /** Throws this error from the named method while `when` returns true; `null` clears. */
  fail(method: keyof JournalFs, error: Error | null, when?: (args: unknown[]) => boolean): void;
  reset(): void;
}

export const errno = (code: string): Error =>
  Object.assign(new Error(`${code}: injected`), { code });

/** The real journal file system with a call log and injectable failures. */
export function faultyFs(base: JournalFs = nodeJournalFs): FaultyFs {
  const faults = new Map<string, { error: Error; when: (args: unknown[]) => boolean }>();
  const calls: string[] = [];
  const wrapped = {} as Record<string, unknown>;
  for (const method of Object.keys(base) as (keyof JournalFs)[]) {
    wrapped[method] = (...args: unknown[]) => {
      calls.push(method);
      const fault = faults.get(method);
      if (fault && fault.when(args)) throw fault.error;
      return (base[method] as (...a: unknown[]) => unknown)(...args);
    };
  }
  return Object.assign(wrapped as unknown as JournalFs, {
    calls,
    fail(
      method: keyof JournalFs,
      error: Error | null,
      when: (args: unknown[]) => boolean = () => true,
    ) {
      if (error) faults.set(method, { error, when });
      else faults.delete(method);
    },
    reset() {
      calls.length = 0;
    },
  });
}
