// Append, rotate and read at every ordering (design-mailbox-journal.md section 5.5, slice 4's
// done check). Both sides are sequences of file-system calls, so the interleavings are enumerated
// at that grain: (a) a reader pass is run before the j-th writer call, for every j; (b) the
// writer's next steps are run before the j-th reader call of one pass, for every placement of its
// three steps. Every ordering must deliver every notice exactly once, in order, with no gap.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  ID,
  LIMITS,
  READ_LIMITS,
  observedFs,
  seriesDir,
} from "../../test/support/journal-fixtures.ts";
import {
  FRAME_PREFIX_BYTES,
  decodeFrame,
  parseJsonObject,
  parseSegmentName,
  segmentName,
} from "./format.ts";
import { nodeJournalFs, type JournalFs } from "./fs.ts";
import { SeriesReader, type PollResult } from "./reader.ts";
import { SeriesWriter } from "./writer.ts";
import { join } from "node:path";

/**
 * The smallest segment the settings allow for this frame cap (a header and one full frame, twice),
 * and notices of about 800 bytes: two fit segment 1 after its header, so the third append rotates.
 */
const SEGMENT_LIMITS = {
  ...LIMITS,
  segmentMaxBytes: 2 * (FRAME_PREFIX_BYTES + LIMITS.frameMaxBytes),
};
const notice = (n: number) => ({ n, p: "x".repeat(775) });

/** The reader under test, or a control with a deliberately removed guard. */
interface Poller {
  poll(): Pick<PollResult, "frames" | "gaps" | "discarded">;
}
type MakePoller = (dir: string, fs: JournalFs) => Poller;

const realReader: MakePoller = (dir, fs) =>
  new SeriesReader({ dir, ...ID, limits: READ_LIMITS, fs });

/**
 * A reader without the drain-then-switch order: it switches to N+1 as soon as it exists, without
 * draining N again first. It exists only to show the ordering enumeration can fail.
 */
const switchWithoutRedrain: MakePoller = (dir, fs) => {
  let seg = 1;
  let off = 0;
  return {
    poll() {
      const frames: PollResult["frames"] = [];
      for (;;) {
        let fd: number;
        try {
          fd = fs.openRead(join(dir, segmentName(seg)));
        } catch {
          return { frames, gaps: [], discarded: false }; // nothing published yet
        }
        const buf = Buffer.alloc(fs.size(fd) - off);
        fs.read(fd, buf, off);
        fs.close(fd);
        let at = 0;
        while (at < buf.length) {
          const d = decodeFrame(buf, at, LIMITS.frameMaxBytes);
          if (d.kind !== "frame") break;
          const body = parseJsonObject(d.body)!;
          if (off + at > 0) frames.push({ segment: seg, offset: off + at, body });
          at = d.next;
        }
        off += at;
        // the guard under test: the next segment is checked after the drain and switched to at once
        if (!fs.list(dir).some((n) => parseSegmentName(n) === seg + 1)) break;
        seg += 1;
        off = 0;
      }
      return { frames, gaps: [], discarded: false };
    },
  };
};

const SCRIPT = [1, 2, 3, 4]; // the third append (n = 3) rotates; n = 3 and n = 4 land in segment 2

function run(
  t: TestContext,
  make: MakePoller,
  mode: "writer-calls" | "reader-calls",
  at: number[],
): { seen: unknown[]; gaps: number } {
  const dir = seriesDir(t);
  const seen: unknown[] = [];
  let gaps = 0;
  const take = (r: ReturnType<Poller["poll"]>) => {
    seen.push(...r.frames.map((f) => f.body.n));
    gaps += r.gaps.length;
  };
  let step = 0;
  let inPass = false;
  const stepWriter = (w: () => SeriesWriter) => {
    if (step < SCRIPT.length) w().append(notice(SCRIPT[step++]!));
  };
  let writer: SeriesWriter | undefined;
  let poller: Poller;
  const wFs =
    mode === "writer-calls"
      ? observedFs((_n, i) => {
          if (!inPass && at.includes(i)) {
            inPass = true;
            take(poller.poll());
            inPass = false;
          }
        })
      : nodeJournalFs;
  const rFs =
    mode === "reader-calls"
      ? observedFs((_n, i) => {
          // before reader call i of the first pass: run the writer steps placed here
          for (let k = 0; k < at.length; k++) if (at[k] === i) stepWriter(() => writer!);
        })
      : nodeJournalFs;
  poller = make(dir, rFs);
  writer = SeriesWriter.open({ dir, ...ID, limits: SEGMENT_LIMITS, fs: wFs });
  if (mode === "reader-calls") {
    take(poller.poll()); // one pass with writer steps interleaved
  }
  while (step < SCRIPT.length) stepWriter(() => writer!);
  // quiesce: the writer is done, so passes with real calls must now converge
  for (let i = 0; i < 3; i++) take(poller.poll());
  return { seen, gaps };
}

/** Number of calls the writer makes for the script and the reader makes for one pass, measured. */
function callCounts(t: TestContext): { writer: number; reader: number } {
  let w = 0;
  const dir = seriesDir(t);
  const wr = SeriesWriter.open({
    dir,
    ...ID,
    limits: SEGMENT_LIMITS,
    fs: observedFs(() => void w++),
  });
  for (const n of SCRIPT) wr.append(notice(n));
  let r = 0;
  new SeriesReader({ dir, ...ID, limits: READ_LIMITS, fs: observedFs(() => void r++) }).poll();
  return { writer: w, reader: r };
}

/** Non-decreasing placements of k steps among slots 0..max. */
function placements(k: number, max: number): number[][] {
  if (k === 0) return [[]];
  const out: number[][] = [];
  const rest = (from: number, left: number, acc: number[]) => {
    if (left === 0) return void out.push(acc);
    for (let i = from; i <= max; i++) rest(i, left - 1, [...acc, i]);
  };
  rest(0, k, []);
  return out;
}

const EXPECTED = SCRIPT;

test("a reader pass before every single call of the writer (append, rotate, append) loses and repeats nothing", (t) => {
  const { writer } = callCounts(t);
  let orderings = 0;
  for (let j = 0; j <= writer; j++) {
    const { seen, gaps } = run(t, realReader, "writer-calls", [j]);
    assert.deepEqual(seen, EXPECTED, `reader pass before writer call ${j}`);
    assert.equal(gaps, 0, `no gap with a reader pass before writer call ${j}`);
    orderings++;
  }
  // two reader passes at once: before call i and before call j >= i
  for (let i = 0; i <= writer; i += 3)
    for (let j = i; j <= writer; j += 2) {
      const { seen } = run(t, realReader, "writer-calls", [i, j]);
      assert.deepEqual(seen, EXPECTED, `reader passes before writer calls ${i} and ${j}`);
      orderings++;
    }
  assert.ok(orderings > writer);
});

test("the writer's steps placed before every reader call of one pass, at every ordering, lose and repeat nothing", (t) => {
  const { reader } = callCounts(t);
  let orderings = 0;
  for (const at of placements(3, reader)) {
    const { seen, gaps } = run(t, realReader, "reader-calls", at);
    assert.deepEqual(seen, EXPECTED, `writer steps before reader calls ${at.join(",")}`);
    assert.equal(gaps, 0, `no gap, ordering ${at.join(",")}`);
    orderings++;
  }
  assert.ok(orderings > reader, `enumerated ${orderings} orderings`);
});

test("control: a reader that switches without draining again loses a notice in some ordering, so the enumeration can fail", (t) => {
  const { reader } = callCounts(t);
  let lost = 0;
  for (const at of placements(3, reader)) {
    const { seen } = run(t, switchWithoutRedrain, "reader-calls", at);
    if (JSON.stringify(seen) !== JSON.stringify(EXPECTED)) lost++;
  }
  assert.ok(lost > 0, "the removed guard must show up as a lost or reordered notice somewhere");
  // and the guard-free reader is fine when the writer is quiet during the pass
  const quiet = run(t, switchWithoutRedrain, "reader-calls", [reader, reader, reader]);
  assert.deepEqual(quiet.seen, EXPECTED);
});
