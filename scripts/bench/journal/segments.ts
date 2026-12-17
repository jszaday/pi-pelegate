// Probe 4 (issue #243): journal segments, rotation, retirement and a reader with an old offset. Every
// step of rotation is a separate function so a crash can be injected after any of them; the outcome is
// read back through a reader and written as a table. Local files only; deterministic, not a timing probe.
//   node segments.ts [WORKDIR]
import fs from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { frame, header, idOf, payloadFor, scan, workDir } from "./lib.ts";

const HDR = 20;
const SEG_MAGIC = Buffer.from("JSEG");
const KEEP_SEGMENTS = 2;
const segName = (n: number): string => `seg-${String(n).padStart(8, "0")}.log`;

function segHeader(epoch: number, n: number): Buffer {
  const h = Buffer.alloc(HDR);
  SEG_MAGIC.copy(h, 0);
  h.writeUInt16LE(1, 4); // format version
  h.writeUInt32LE(epoch, 8);
  h.writeUInt32LE(n, 12);
  h.writeUInt32LE(crc32(h.subarray(0, 16)), 16);
  return h;
}
function readHeader(path: string): { epoch: number; n: number } | undefined {
  const fd = fs.openSync(path, "r");
  const h = Buffer.alloc(HDR);
  const got = fs.readSync(fd, h, 0, HDR, 0);
  fs.closeSync(fd);
  if (got < HDR || h.compare(SEG_MAGIC, 0, 4, 0, 4) !== 0) return undefined;
  if (h.readUInt32LE(16) !== crc32(h.subarray(0, 16))) return undefined;
  return { epoch: h.readUInt32LE(8), n: h.readUInt32LE(12) };
}
const markerFor = (next: number): Buffer => {
  const p = Buffer.alloc(8);
  p[0] = 0xff;
  p.writeUInt32LE(next, 4);
  return p;
};
const isMarker = (p: Buffer): number | undefined =>
  p[0] === 0xff && p.length === 8 ? p.readUInt32LE(4) : undefined;

const segments = (dir: string): number[] =>
  fs
    .readdirSync(dir)
    .map((f) => /^seg-(\d{8})\.log$/.exec(f)?.[1])
    .filter((x): x is string => x !== undefined)
    .map(Number)
    .sort((a, b) => a - b);

class Crash extends Error {}
/** Steps of a rotation by writer 'run'; crashAfter = number of steps that complete before the crash. */
function rotate(dir: string, from: number, epoch: number, run: string, crashAfter: number): void {
  const tmp = join(dir, `seg-${from + 1}.tmp-${run}`);
  const steps: (() => void)[] = [
    () => fs.writeFileSync(tmp, segHeader(epoch, from + 1)), // R1 header into a private temp file
    () => {
      try {
        fs.linkSync(tmp, join(dir, segName(from + 1))); // R2 publish; EEXIST means another writer already did
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    },
    () => fs.unlinkSync(tmp), // R3 drop the temp name
    () => fs.appendFileSync(join(dir, segName(from)), frame(markerFor(from + 1))), // R4 seal the old segment
  ];
  for (let i = 0; i < steps.length; i++) {
    if (i === crashAfter) throw new Crash(`crash after ${i} steps`);
    steps[i]!();
  }
}
const retire = (dir: string): void => {
  const all = segments(dir);
  for (const n of all.slice(0, Math.max(0, all.length - KEEP_SEGMENTS)))
    fs.rmSync(join(dir, segName(n)), { force: true });
};

function newJournal(dir: string, epoch: number): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, segName(1)), segHeader(epoch, 1));
}
/** Append as a fresh writer: open the highest segment; optionally repair a missing seal on the one below. */
function writeRecords(
  dir: string,
  writer: number,
  from: number,
  count: number,
  repair: boolean,
): void {
  const all = segments(dir);
  const top = all[all.length - 1]!;
  if (repair && all.length > 1) {
    const below = all[all.length - 2]!;
    const bytes = fs.readFileSync(join(dir, segName(below))).subarray(HDR);
    const sealed = scan(bytes).records.some((p) => isMarker(p) !== undefined);
    if (!sealed) fs.appendFileSync(join(dir, segName(below)), frame(markerFor(top)));
  }
  for (let i = 0; i < count; i++)
    fs.appendFileSync(join(dir, segName(top)), frame(payloadFor(writer, from + i)));
}

interface ReaderState {
  epoch: number;
  seg: number;
  off: number;
}
interface PassResult {
  ids: string[];
  gaps: number;
}
/** One reader pass: follows seals; with fallback it also steps to a next segment that exists without a seal. */
function readerPass(
  dir: string,
  st: ReaderState,
  o: { fallback: boolean; checkEpoch: boolean },
): PassResult {
  const ids: string[] = [];
  let gaps = 0;
  for (let guard = 0; guard < 64; guard++) {
    const path = join(dir, segName(st.seg));
    if (!fs.existsSync(path)) {
      const later = segments(dir).filter((n) => n > st.seg);
      if (later.length === 0) return { ids, gaps };
      gaps++; // the segment the offset points into is gone: history unknown, reconcile
      st.seg = later[0]!;
      st.off = HDR;
      continue;
    }
    const h = readHeader(path);
    if (o.checkEpoch && h !== undefined && h.epoch !== st.epoch) {
      gaps++; // another journal lives here now: the offset means nothing
      st.epoch = h.epoch;
      st.seg = h.n;
      st.off = HDR;
      continue;
    }
    const buf = fs.readFileSync(path);
    const s = scan(buf.subarray(Math.min(st.off, buf.length)));
    let next: number | undefined;
    for (const p of s.records) {
      const m = isMarker(p);
      if (m === undefined) ids.push(idOf(p));
      else next = m;
    }
    st.off += s.consumed;
    const hasNext = fs.existsSync(join(dir, segName(st.seg + 1)));
    if (next !== undefined && hasNext) {
      st.seg = next;
      st.off = HDR;
    } else if (next === undefined && o.fallback && hasNext && st.off >= buf.length) {
      st.seg += 1;
      st.off = HDR;
    } else return { ids, gaps };
  }
  return { ids, gaps };
}

const work = workDir(process.argv[2]);
const dir = join(work, "journal");
const EPOCH = 7;
const want = (w: number, n: number, start = 0): string[] =>
  Array.from({ length: n }, (_, i) => `${w}:${start + i}`);

header("Probe 4: rotation, retirement, old offsets");

console.log(
  "\n### A. Crash during rotation by writer 1, then writer 2 appends 5 records, then a reader that had consumed 3 of writer 1's 5 records",
);
console.log(
  "| crash point (steps done) | disk after crash | repair rule | reader rule | records missing | gap flagged |",
);
console.log("|---|---|---|---|---|---|");
const stepNames = [
  "none (R1 not run)",
  "R1 temp header written",
  "R2 next segment published",
  "R3 temp name removed",
  "R4 seal appended (complete)",
];
for (let crashAfter = 0; crashAfter <= 4; crashAfter++) {
  for (const repair of [false, true]) {
    for (const fallback of [false, true]) {
      newJournal(dir, EPOCH);
      writeRecords(dir, 1, 0, 5, false);
      const st: ReaderState = { epoch: EPOCH, seg: 1, off: HDR };
      const first = readerPass(dir, st, { fallback: false, checkEpoch: true });
      // Rewind to after record 3 by re-reading: keep the first three ids as delivered.
      const delivered = new Set(first.ids.slice(0, 3));
      st.off = HDR;
      const skip = scan(fs.readFileSync(join(dir, segName(1))).subarray(HDR));
      let consumed = 0;
      for (let i = 0; i < 3; i++) consumed += 12 + skip.records[i]!.length;
      st.off = HDR + consumed;
      try {
        rotate(dir, 1, EPOCH, "w1", crashAfter);
      } catch (e) {
        if (!(e instanceof Crash)) throw e;
      }
      const disk = fs
        .readdirSync(dir)
        .map((f) => f.replace("seg-0000000", "s").replace(".log", "").replace("seg-", "t"))
        .join(" ");
      writeRecords(dir, 2, 0, 5, repair);
      const res = readerPass(dir, st, { fallback, checkEpoch: true });
      for (const id of res.ids) delivered.add(id);
      const missing = [...want(1, 5), ...want(2, 5)].filter((id) => !delivered.has(id));
      console.log(
        `| ${crashAfter}: ${stepNames[crashAfter]} | ${disk} | ${repair ? "writer seals if missing" : "none"} | ${fallback ? "step to next if it exists" : "seal only"} | ${missing.length === 0 ? "none" : missing.join(",")} | ${res.gaps} |`,
      );
    }
  }
}

console.log("\n### B. Two writers rotate the same segment concurrently (both run R1..R4)");
{
  newJournal(dir, EPOCH);
  writeRecords(dir, 1, 0, 3, false);
  rotate(dir, 1, EPOCH, "w1", 99);
  rotate(dir, 1, EPOCH, "w2", 99);
  writeRecords(dir, 2, 0, 2, false);
  const st: ReaderState = { epoch: EPOCH, seg: 1, off: HDR };
  const res = readerPass(dir, st, { fallback: false, checkEpoch: true });
  console.log(
    `segments on disk: ${segments(dir).join(",")}; temp files left: ${fs.readdirSync(dir).filter((f) => f.includes(".tmp-")).length}; seals in segment 1: ${scan(fs.readFileSync(join(dir, segName(1))).subarray(HDR)).records.filter((p) => isMarker(p) !== undefined).length}; reader got ${res.ids.length} of 5 records, gaps ${res.gaps}`,
  );
}

console.log(
  "\n### C. Straggler: a writer holding the old segment open appends after the seal and after the reader has moved on",
);
{
  newJournal(dir, EPOCH);
  writeRecords(dir, 1, 0, 3, false);
  const stale = fs.openSync(join(dir, segName(1)), "a");
  rotate(dir, 1, EPOCH, "w1", 99);
  writeRecords(dir, 2, 0, 2, false);
  const st: ReaderState = { epoch: EPOCH, seg: 1, off: HDR };
  const before = readerPass(dir, st, { fallback: false, checkEpoch: true });
  for (let i = 0; i < 2; i++) fs.writeSync(stale, frame(payloadFor(3, i)));
  fs.closeSync(stale);
  const res = readerPass(dir, st, { fallback: false, checkEpoch: true });
  const got = [...before.ids, ...res.ids];
  const missing = [...want(1, 3), ...want(2, 2), ...want(3, 2)].filter((id) => !got.includes(id));
  console.log(
    `records the reader never sees: ${missing.join(",") || "none"}; gaps flagged ${res.gaps} (covered only by a reconcile scan)`,
  );
}

console.log("\n### D. Reader with an old offset");
console.log("| case | delivered | missing | gap flagged | silent loss |");
console.log("|---|---|---|---|---|");
function oldOffsetCase(
  name: string,
  setup: () => { st: ReaderState; all: string[]; delivered: string[] },
  o: { checkEpoch: boolean },
): void {
  const { st, all, delivered } = setup();
  const res = readerPass(dir, st, { fallback: false, checkEpoch: o.checkEpoch });
  const got = new Set([...delivered, ...res.ids]);
  const missing = all.filter((id) => !got.has(id));
  console.log(
    `| ${name} | ${res.ids.length} | ${missing.length} | ${res.gaps} | ${res.gaps === 0 ? missing.length : 0} |`,
  );
}
const offsetAfter = (n: number): number => {
  const s = scan(fs.readFileSync(join(dir, segName(1))).subarray(HDR));
  let c = 0;
  for (let i = 0; i < n; i++) c += 12 + s.records[i]!.length;
  return HDR + c;
};
const built = (): void => {
  newJournal(dir, EPOCH);
  writeRecords(dir, 1, 0, 6, false);
};
oldOffsetCase(
  "rotated, old segment retained",
  () => {
    built();
    const off = offsetAfter(2);
    rotate(dir, 1, EPOCH, "w1", 99);
    writeRecords(dir, 2, 0, 3, false);
    return {
      st: { epoch: EPOCH, seg: 1, off },
      all: [...want(1, 6), ...want(2, 3)],
      delivered: want(1, 2),
    };
  },
  { checkEpoch: true },
);
oldOffsetCase(
  "rotated twice, oldest retired (offset in a deleted segment)",
  () => {
    built();
    const off = offsetAfter(2);
    rotate(dir, 1, EPOCH, "w1", 99);
    writeRecords(dir, 2, 0, 3, false);
    rotate(dir, 2, EPOCH, "w1", 99);
    writeRecords(dir, 3, 0, 2, false);
    retire(dir);
    return {
      st: { epoch: EPOCH, seg: 1, off },
      all: [...want(1, 6), ...want(2, 3), ...want(3, 2)],
      delivered: want(1, 2),
    };
  },
  { checkEpoch: true },
);
for (const checkEpoch of [false, true]) {
  oldOffsetCase(
    `journal replaced by a new epoch (restore, reset), epoch check ${checkEpoch ? "on" : "off"}`,
    () => {
      built();
      const off = offsetAfter(4);
      newJournal(dir, EPOCH + 1);
      writeRecords(dir, 5, 0, 12, false);
      return { st: { epoch: EPOCH, seg: 1, off }, all: want(5, 12), delivered: [] };
    },
    { checkEpoch },
  );
}
console.log(
  "\nCompaction is one unlink of the oldest segments beyond the retained count (retire); a crash leaves either file set, both readable. Orphan temp names (R1 or R2 crash) are ignored by segment listing.",
);
header("done");
