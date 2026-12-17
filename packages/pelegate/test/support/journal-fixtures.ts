// Shared setup for the journal tests: a temporary series directory, a wrapper to break or observe
// single file-system calls, and a hand-built segment (to make the on-disk shapes a writer never
// produces: a reset epoch, a copied series, a bad header).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  encodeFrame,
  encodeHeaderBody,
  encodeJsonBody,
  makeHeader,
  segmentName,
  type SegmentHeader,
} from "../../src/journal/format.ts";
import { nodeJournalFs, type JournalFs } from "../../src/journal/fs.ts";
import type { WriterLimits } from "../../src/journal/writer.ts";

export const ID = { epoch: "e1", host: "h1", series: "s1" };

/** Small caps so rotation and the frame cap are cheap to reach: 2 x (10 + 1024) fits 4096 twice. */
export const LIMITS: WriterLimits = {
  frameMaxBytes: 1024,
  segmentMaxBytes: 4096,
  retainedSegments: 2,
  appendAttempts: 3,
};

export const READ_LIMITS = { frameMaxBytes: LIMITS.frameMaxBytes, tailReopenAttempts: 3 };

/** A fresh series directory under the test temp root, removed after the test. */
export function seriesDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-journal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, ID.epoch, ID.host, ID.series);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The real file system with some calls replaced. */
export function wrapFs(over: Partial<JournalFs>, base: JournalFs = nodeJournalFs): JournalFs {
  return { ...base, ...over };
}

/** Counts and optionally intercepts every call of a port: `before(name, index)` runs before call `index`. */
export function observedFs(
  before: (name: keyof JournalFs, index: number) => void,
  base: JournalFs = nodeJournalFs,
): JournalFs {
  let index = 0;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(base) as (keyof JournalFs)[]) {
    out[name] = (...args: unknown[]) => {
      before(name, index++);
      return (base[name] as (...a: unknown[]) => unknown)(...args);
    };
  }
  return out as unknown as JournalFs;
}

/** Writes segment `n` by hand: its header (overridable) and one frame per notice. */
export function handSegment(
  dir: string,
  n: number,
  notices: Record<string, unknown>[],
  header: Partial<SegmentHeader> = {},
  id = ID,
): void {
  const h = { ...makeHeader(id, n), ...header };
  const frames = [
    encodeFrame(encodeHeaderBody(h), LIMITS.frameMaxBytes),
    ...notices.map((x) => encodeFrame(encodeJsonBody(x), LIMITS.frameMaxBytes)),
  ];
  writeFileSync(join(dir, segmentName(n)), Buffer.concat(frames));
}
