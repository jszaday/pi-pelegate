import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { encodeHead, encodeSpan, traceFileName } from "../kinds/trace-format.ts";
import { DEFAULTS } from "../settings/schema.ts";
import {
  listTraceFiles,
  nodeTraceListFs,
  readListedTraceFile,
  readTraceDirectory,
} from "./trace-read.ts";

const PROCESS = "33333333-3333-4333-8333-333333333333";
const id = (number: number) => ({ startMs: 5, pid: 6, process: PROCESS, number });
const nameOf = (number: number) => traceFileName(id(number))!;
const HEAD = encodeHead({ ...id(1), role: "owner", startUs: 1, open: [], lost: 0 })!;
const SPAN = encodeSpan({
  id: 1,
  op: "peers.list",
  startUs: 2,
  durationUs: 3,
  outcome: "ok",
})!;

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "trace-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const read = (dir: string, readMaxBytes = DEFAULTS.trace.readMaxBytes) =>
  readTraceDirectory({
    dir,
    settings: () => ({ ...DEFAULTS, trace: { ...DEFAULTS.trace, readMaxBytes } }),
  });

test("what cannot be used is reported by name, and no symbolic link is followed", (t) => {
  const dir = directory(t);
  const live = join(dir, "live");
  mkdirSync(live);
  writeFileSync(join(live, nameOf(1)), HEAD + SPAN + '{"k":"sp');
  writeFileSync(join(dir, "target"), HEAD);
  symlinkSync(join(dir, "target"), join(live, nameOf(2)));
  mkdirSync(join(live, nameOf(3)));
  writeFileSync(join(live, nameOf(4)), "not a head\n");
  writeFileSync(join(live, nameOf(5)), HEAD.replace('"v":1', '"v":2'));
  writeFileSync(join(live, "notes.txt"), HEAD);
  execFileSync("mkfifo", [join(live, nameOf(6))]);
  const result = read(live);
  assert.deepEqual(
    result.files.map((f) => [f.name, f.file.operations.length, f.file.skipped, f.truncated]),
    [[nameOf(1), 1, 1, false]],
  );
  assert.deepEqual(Object.fromEntries(result.unused.map((u) => [u.name, u.reason])), {
    [nameOf(2)]: "not-regular",
    [nameOf(3)]: "not-regular",
    [nameOf(4)]: "invalid",
    [nameOf(5)]: "version",
    [nameOf(6)]: "not-regular",
    "notes.txt": "name",
  });
  // A link or a pipe that takes a file's place after the listing is refused at the open.
  for (const number of [2, 6])
    assert.deepEqual(readListedTraceFile(join(live, nameOf(number)), 1000), {
      ok: false,
      reason: "not-regular",
    });
});

test("at most trace.readMaxBytes are read", (t) => {
  const dir = directory(t);
  const path = join(dir, nameOf(1));
  writeFileSync(path, HEAD + SPAN);
  const whole = HEAD.length + SPAN.length;
  assert.equal(read(dir, whole).files[0]!.truncated, false);
  appendFileSync(path, SPAN.replace('"id":1', '"id":2'));
  const [file] = read(dir, whole).files;
  assert.equal(file!.truncated, true);
  assert.equal(file!.file.operations.length, 1);
  assert.equal(file!.file.skipped, 0, "not a byte beyond the limit is parsed");
});

test("a file that vanishes between listing and reading is reported", (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, nameOf(1)), HEAD);
  const { files } = listTraceFiles(dir);
  unlinkSync(files[0]!.path);
  assert.deepEqual(readListedTraceFile(files[0]!.path, 1000), { ok: false, reason: "vanished" });
  const gone = listTraceFiles(dir, {
    list: () => [nameOf(1)],
    lstat: nodeTraceListFs.lstat,
  });
  assert.deepEqual(gone, { files: [], unused: [{ name: nameOf(1), reason: "vanished" }] });
});

test("an absent directory is empty; a symbolic link to one is refused", (t) => {
  const dir = directory(t);
  assert.deepEqual(read(join(dir, "none")), { files: [], unused: [] });
  symlinkSync(dir, join(dir, "link"));
  assert.throws(() => read(join(dir, "link")), /not a directory; .*replace it/);
});
