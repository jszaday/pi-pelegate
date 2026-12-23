// Migration and bump over a fake lock and the real file system: marker handling, recovery, the
// ownership guards and every failure's cause and action. Crash-at-each-step tests with real child
// processes live in store/journal-migration.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { nodeJournalFs, type JournalFs } from "./fs.ts";
import {
  bump,
  migrate,
  type MigrationClaim,
  type MigrationLock,
  type MigrationResult,
} from "./migration.ts";

const HOST = "host-a";
const OTHER = "host-b";
const EPOCH_A = "a".repeat(32);
const EPOCH_B = "b".repeat(32);
const EPOCH_C = "c".repeat(32);

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pelegate-migration-unit-"));
  roots.push(root);
  const journalDir = join(root, "journal");
  const marker = join(journalDir, "format.json");
  const lock = {
    owner: undefined as string | undefined,
    claims: 0,
    releases: 0,
    override: undefined as MigrationClaim | undefined,
    releaseThrows: false,
  };
  const port: MigrationLock = {
    tryClaim(runId) {
      lock.claims++;
      if (lock.override) return lock.override;
      lock.owner = runId;
      return {
        kind: "claimed",
        release: () => {
          lock.releases++;
          if (lock.releaseThrows) throw new Error("EBUSY");
          lock.owner = undefined;
        },
      };
    },
    readOwnerRun: () => lock.owner,
  };
  const base = () => ({
    journalDir,
    hostId: HOST,
    runId: randomUUID(),
    lock: port,
    fs: nodeJournalFs,
  });
  return { root, journalDir, marker, lock, base };
}

type Fixture = ReturnType<typeof fixture>;

function putMarker(f: Fixture, over: Record<string, unknown> = {}): string {
  mkdirSync(f.journalDir, { recursive: true });
  const text = JSON.stringify({
    major: 1,
    minor: 0,
    state: "ready",
    epoch: EPOCH_A,
    runId: randomUUID(),
    hostId: HOST,
    ...over,
  });
  writeFileSync(f.marker, text);
  return text;
}

const read = (f: Fixture) => readFileSync(f.marker, "utf8");
const names = (f: Fixture) => readdirSync(f.journalDir).sort();

function assertFailure(
  r: { status: string },
  status: string,
): asserts r is MigrationResult & { cause: string; action: string } {
  assert.equal(r.status, status, JSON.stringify(r));
  const failure = r as { cause?: unknown; action?: unknown };
  assert.ok(typeof failure.cause === "string" && failure.cause.length > 0, "a cause");
  assert.ok(typeof failure.action === "string" && failure.action.length > 0, "an action");
}

test("a first migration writes a ready marker and one epoch directory, then releases", () => {
  const f = fixture();
  const steps: number[] = [];
  const r = migrate({ ...f.base(), beforeStep: (n) => steps.push(n) });
  assert.equal(r.status, "ready");
  const m = JSON.parse(read(f));
  assert.deepEqual([m.major, m.minor, m.state, m.hostId], [1, 0, "ready", HOST]);
  assert.match(m.epoch, /^[0-9a-f]{32}$/);
  assert.deepEqual(names(f), ["format.json", m.epoch].sort());
  assert.deepEqual(steps, [1, 2, 3, 4, 5, 6]);
  assert.equal(f.lock.owner, undefined);
  assert.equal(f.lock.releases, 1);
});

test("a ready marker at this major is left untouched", () => {
  const f = fixture();
  const text = putMarker(f, { minor: 7 });
  const r = migrate(f.base());
  assert.deepEqual(r, { status: "ready", epoch: EPOCH_A, migrated: false });
  assert.equal(read(f), text);
  assert.deepEqual(names(f), ["format.json"]);
  assert.equal(f.lock.releases, 1);
});

test("a ready marker is ready while another process holds the lock, on this host or another (#274)", () => {
  const cases: MigrationClaim[] = [
    { kind: "busy" },
    { kind: "held-other-host", hostId: OTHER, runId: randomUUID() },
    { kind: "unverifiable", cause: "owner record unreadable" },
  ];
  for (const claim of cases) {
    const f = fixture();
    const text = putMarker(f);
    f.lock.override = claim;
    assert.deepEqual(migrate(f.base()), { status: "ready", epoch: EPOCH_A, migrated: false });
    assert.equal(read(f), text);
    // A marker that is not ready still needs the lock, and says why it could not have it.
    putMarker(f, { state: "migrating" });
    assertFailure(migrate(f.base()), claim.kind);
  }
});

test("an unusable host identifier is refused before the lock is touched", () => {
  const f = fixture();
  for (const hostId of ["", "..", "a/b", "x".repeat(65), "x".repeat(256)]) {
    const r = migrate({ ...f.base(), hostId });
    assertFailure(r, "host-id-unavailable");
    assert.ok(r.cause.includes("1 to 64 characters"), r.cause);
  }
  assert.equal(f.lock.claims, 0);
  assert.equal(existsSync(f.journalDir), false);
});

test("a 64-character host identifier migrates; the marker reads back under it", () => {
  const f = fixture();
  const hostId = "h".repeat(64);
  assert.equal(migrate({ ...f.base(), hostId }).status, "ready");
  assert.equal(migrate({ ...f.base(), hostId }).status, "ready");
  assert.equal(JSON.parse(read(f)).hostId, hostId);
});

test("a ready marker whose run id is a version 7 UUID is read, not rejected", () => {
  const f = fixture();
  const text = putMarker(f, { runId: "01890a5d-ac96-774b-bcce-b302099a8057" });
  assert.deepEqual(migrate(f.base()), { status: "ready", epoch: EPOCH_A, migrated: false });
  assert.equal(read(f), text);
});

test("a newer major is held: nothing is written and the file is byte-identical", () => {
  const f = fixture();
  mkdirSync(f.journalDir, { recursive: true });
  const text = JSON.stringify({ major: 2, shape: "unknown to this build" });
  writeFileSync(f.marker, text);
  const r = migrate(f.base());
  assertFailure(r, "newer-major");
  assert.equal((r as { foundMajor: number }).foundMajor, 2);
  assert.equal((r as { supportedMajor: number }).supportedMajor, 1);
  assert.equal(read(f), text);
  assert.deepEqual(names(f), ["format.json"]);
  const b = bump({ ...f.base(), expectedEpoch: EPOCH_A });
  assertFailure(b, "newer-major");
  assert.equal(read(f), text);
});

test("a malformed marker is never overwritten", () => {
  const cases: (string | Buffer)[] = [
    "not json at all",
    "[1,2]",
    "null",
    Buffer.from([0xff, 0xfe, 0x00]),
    JSON.stringify({
      major: 0,
      minor: 0,
      state: "ready",
      epoch: EPOCH_A,
      runId: randomUUID(),
      hostId: HOST,
    }),
    JSON.stringify({
      major: 1,
      minor: 0,
      state: "ready",
      epoch: "../x",
      runId: randomUUID(),
      hostId: HOST,
    }),
    JSON.stringify({
      major: 1,
      minor: 0,
      state: "done",
      epoch: EPOCH_A,
      runId: randomUUID(),
      hostId: HOST,
    }),
    JSON.stringify({
      major: 1,
      minor: 0,
      state: "ready",
      epoch: EPOCH_A,
      runId: "r",
      hostId: HOST,
    }),
    JSON.stringify({ major: 1, minor: 0, state: "ready", epoch: EPOCH_A }),
  ];
  for (const content of cases) {
    const f = fixture();
    mkdirSync(f.journalDir, { recursive: true });
    writeFileSync(f.marker, content);
    const before = readFileSync(f.marker);
    assertFailure(migrate(f.base()), "marker-invalid");
    assertFailure(bump({ ...f.base(), expectedEpoch: EPOCH_A }), "marker-invalid");
    assert.ok(readFileSync(f.marker).equals(before), "byte-identical");
    assert.deepEqual(names(f), ["format.json"]);
    assert.equal(f.lock.owner, undefined, "the lock is released");
  }
});

test("a migrating marker from another host is refused and left alone", () => {
  const f = fixture();
  const holderRun = randomUUID();
  const text = putMarker(f, { state: "migrating", hostId: OTHER, runId: holderRun });
  mkdirSync(join(f.journalDir, EPOCH_A));
  const r = migrate(f.base());
  assertFailure(r, "held-other-host");
  assert.equal((r as { holderHostId: string }).holderHostId, OTHER);
  assert.equal((r as { holderRunId: string }).holderRunId, holderRun);
  assert.match(r.action, /pelegate journal forget-host host-b/);
  assert.match(r.action, /earlier identifier/);
  assert.equal(read(f), text);
  assert.ok(existsSync(join(f.journalDir, EPOCH_A)));
  assert.equal(f.lock.releases, 1);
});

test("a migrating marker from this host is recovered: only its epoch directory goes", () => {
  const f = fixture();
  putMarker(f, { state: "migrating" });
  mkdirSync(join(f.journalDir, EPOCH_A, "host-a"), { recursive: true });
  writeFileSync(join(f.journalDir, EPOCH_A, "host-a", "x.seg"), "x");
  mkdirSync(join(f.journalDir, EPOCH_B));
  mkdirSync(join(f.journalDir, "registry"));
  writeFileSync(join(f.root, "outside.txt"), "keep");
  const r = migrate(f.base());
  assert.equal(r.status, "ready");
  const m = JSON.parse(read(f));
  assert.equal(m.state, "ready");
  assert.notEqual(m.epoch, EPOCH_A);
  assert.equal(existsSync(join(f.journalDir, EPOCH_A)), false, "the abandoned epoch is deleted");
  assert.ok(existsSync(join(f.journalDir, EPOCH_B)), "an unrelated epoch is left for the sweep");
  assert.ok(existsSync(join(f.journalDir, "registry")));
  assert.ok(existsSync(join(f.journalDir, m.epoch)));
  assert.equal(readFileSync(join(f.root, "outside.txt"), "utf8"), "keep");
});

test("recovery deletes nothing for an epoch name the migration did not create", () => {
  const f = fixture();
  const text = putMarker(f, { state: "migrating", epoch: "registry" });
  mkdirSync(join(f.journalDir, "registry"));
  assertFailure(migrate(f.base()), "marker-invalid");
  assert.ok(existsSync(join(f.journalDir, "registry")));
  assert.equal(read(f), text);
});

test("recovery refuses an epoch directory that is a symlink out of the journal directory", () => {
  const f = fixture();
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  const text = putMarker(f, { state: "migrating" });
  symlinkSync(outside, join(f.journalDir, EPOCH_A));
  assertFailure(migrate(f.base()), "io");
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep");
  assert.equal(read(f), text);
});

test("a lock owner that stops naming this run stops the migration at each step", () => {
  const expected: Record<number, { journal: boolean; marker?: string; dirs: number }> = {
    3: { journal: false, dirs: 0 },
    4: { journal: true, marker: "migrating", dirs: 0 },
    5: { journal: true, marker: "migrating", dirs: 1 },
  };
  for (const step of [3, 4, 5]) {
    const f = fixture();
    const r = migrate({
      ...f.base(),
      beforeStep: (n) => {
        if (n === step) f.lock.owner = randomUUID();
      },
    });
    assertFailure(r, "lost-ownership");
    const want = expected[step]!;
    assert.equal(existsSync(f.journalDir), want.journal, `journal dir at ${step}`);
    if (want.marker) {
      assert.equal(JSON.parse(read(f)).state, want.marker);
      assert.equal(names(f).length - 1, want.dirs);
    }
  }
});

test("a marker that stops naming this run stops the migration", () => {
  for (const step of [4, 5]) {
    const f = fixture();
    let theirs = "";
    const r = migrate({
      ...f.base(),
      beforeStep: (n) => {
        if (n === step)
          theirs = putMarker(f, { state: "migrating", epoch: EPOCH_B, hostId: OTHER });
      },
    });
    assertFailure(r, "lost-ownership");
    assert.equal(read(f), theirs, "the other run's marker is not overwritten");
  }
});

test("a claim that does not succeed writes nothing and says why", () => {
  const cases: [MigrationClaim, string][] = [
    [{ kind: "busy" }, "busy"],
    [{ kind: "held-other-host", hostId: OTHER, runId: randomUUID() }, "held-other-host"],
    [{ kind: "unverifiable", cause: "owner record unreadable" }, "unverifiable"],
  ];
  for (const [claim, status] of cases) {
    const f = fixture();
    f.lock.override = claim;
    const r = migrate(f.base());
    assertFailure(r, status);
    assert.equal(existsSync(f.journalDir), false);
    if (claim.kind === "held-other-host") {
      assert.match(r.action, /pelegate journal forget-host host-b/);
      assert.equal((r as { holderHostId: string }).holderHostId, OTHER);
      assert.match((r as { cause: string }).cause, new RegExp(claim.runId!));
    }
    if (claim.kind === "unverifiable")
      assert.match((r as { cause: string }).cause, /owner record unreadable/);
    assertFailure(bump({ ...f.base(), expectedEpoch: EPOCH_A }), status);
  }
});

test("a file-system failure is reported as io, with the lock released", () => {
  const f = fixture();
  const failing: JournalFs = {
    ...nodeJournalFs,
    writeFileAtomic: () => {
      throw Object.assign(new Error("EIO: disk gone"), { code: "EIO" });
    },
  };
  assertFailure(migrate({ ...f.base(), fs: failing }), "io");
  assert.equal(f.lock.releases, 1);
  assert.equal(f.lock.owner, undefined);
});

// Mutations in `writeFileAtomic`: write in place; no file sync; no directory sync.
test("the marker is replaced by a synced temporary file, then the directory is synced", (t) => {
  if (process.platform === "win32") return t.skip("directories are not synced on Windows");
  const f = fixture();
  const old = putMarker(f);
  const paths = new Map<number, string>();
  const steps: string[] = [];
  const { openSync, fsyncSync, renameSync } = fs;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = openSync(...args);
    paths.set(fd, String(args[0]));
    return fd;
  });
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const path = paths.get(fd)!;
    if (path === dirname(f.marker)) steps.push(`sync directory, marker ${read(f)}`);
    else steps.push(`sync ${readFileSync(path, "utf8")}, marker ${read(f)}`);
    fsyncSync(fd);
  });
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    steps.push("rename");
    renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    nodeJournalFs.writeFileAtomic(f.marker, Buffer.from("new"));
    // A segment is built this way before it is linked into place.
    nodeJournalFs.createFile(join(f.journalDir, "segment"), Buffer.from("header"));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(steps, [
    `sync new, marker ${old}`,
    "rename",
    "sync directory, marker new",
    "sync header, marker new",
  ]);
});

test("a new or removed epoch directory is synced before a marker that relies on it is written", () => {
  const f = fixture();
  const calls: string[] = [];
  const name = (path: string) => (path === f.journalDir ? "journal" : basename(path));
  const record =
    (step: string, real: (path: string) => void) =>
    (path: string): void => {
      calls.push(`${step} ${name(path)}`);
      real(path);
    };
  const watched: JournalFs = {
    ...nodeJournalFs,
    mkdir: record("mkdir", nodeJournalFs.mkdir),
    removeDir: record("remove", nodeJournalFs.removeDir),
    fsyncDir: record("sync", nodeJournalFs.fsyncDir),
    writeFileAtomic: (path, data) => {
      calls.push(`marker ${(JSON.parse(Buffer.from(data).toString()) as { state: string }).state}`);
      nodeJournalFs.writeFileAtomic(path, data);
    },
  };
  // Recovers the epoch a dead run on this host left half made, then migrates.
  putMarker(f, { state: "migrating" });
  mkdirSync(join(f.journalDir, EPOCH_A));
  const r = migrate({ ...f.base(), fs: watched, newEpoch: () => EPOCH_B });
  assert.equal(r.status, "ready", JSON.stringify(r));
  assert.deepEqual(calls, [
    `remove ${EPOCH_A}`,
    "sync journal",
    "mkdir journal",
    "marker migrating",
    `mkdir ${EPOCH_B}`,
    "sync journal",
    "marker ready",
  ]);

  calls.length = 0;
  const b = bump({ ...f.base(), fs: watched, expectedEpoch: EPOCH_B, newEpoch: () => EPOCH_C });
  assert.equal(b.status, "bumped", JSON.stringify(b));
  assert.deepEqual(calls, [`mkdir ${EPOCH_C}`, "sync journal", "marker ready"]);
});

test("a lock that cannot be released after the commit still reports ready, with a warning", () => {
  const f = fixture();
  f.lock.releaseThrows = true;
  const r = migrate(f.base());
  assert.equal(r.status, "ready");
  assert.match((r as { releaseWarning: string }).releaseWarning, /not released/);
  assert.equal(JSON.parse(read(f)).state, "ready");
});

test("a bump needs a ready marker", () => {
  const f = fixture();
  assertFailure(bump({ ...f.base(), expectedEpoch: EPOCH_A }), "not-ready");
  putMarker(f, { state: "migrating" });
  const text = read(f);
  assertFailure(bump({ ...f.base(), expectedEpoch: EPOCH_A }), "not-ready");
  assert.equal(read(f), text);
});

test("a bump writes a new epoch directory and a ready marker, and leaves the old epoch", () => {
  const f = fixture();
  putMarker(f);
  mkdirSync(join(f.journalDir, EPOCH_A));
  const r = bump({ ...f.base(), expectedEpoch: EPOCH_A });
  assert.equal(r.status, "bumped");
  const m = JSON.parse(read(f));
  assert.equal(m.state, "ready");
  assert.notEqual(m.epoch, EPOCH_A);
  assert.equal((r as { epoch: string }).epoch, m.epoch);
  assert.equal((r as { previousEpoch: string }).previousEpoch, EPOCH_A);
  assert.deepEqual(names(f), ["format.json", EPOCH_A, m.epoch].sort());
});

test("a bump from another epoch than the marker's is already-bumped and writes nothing", () => {
  const f = fixture();
  const text = putMarker(f, { epoch: EPOCH_B });
  const r = bump({ ...f.base(), expectedEpoch: EPOCH_A });
  assert.deepEqual(r, { status: "already-bumped", epoch: EPOCH_B });
  assert.equal(read(f), text);
  assert.deepEqual(names(f), ["format.json"]);
});

test("a bump stops when the lock owner or the marker changes under it", () => {
  for (const step of [3, 4]) {
    const f = fixture();
    putMarker(f);
    const text = read(f);
    const r = bump({
      ...f.base(),
      expectedEpoch: EPOCH_A,
      beforeStep: (n) => {
        if (n === step) f.lock.owner = randomUUID();
      },
    });
    assertFailure(r, "lost-ownership");
    assert.equal(read(f), text);
  }
  for (const step of [3, 4]) {
    const f = fixture();
    putMarker(f);
    let theirs = "";
    const r = bump({
      ...f.base(),
      expectedEpoch: EPOCH_A,
      beforeStep: (n) => {
        if (n === step) theirs = putMarker(f, { epoch: EPOCH_B });
      },
    });
    assertFailure(r, "lost-ownership");
    assert.equal(read(f), theirs);
  }
});

test("recovery re-checks the lock owner after deleting the abandoned epoch, before writing the marker", () => {
  const f = fixture();
  const text = putMarker(f, { state: "migrating" });
  mkdirSync(join(f.journalDir, EPOCH_A));
  const racing: JournalFs = {
    ...nodeJournalFs,
    removeDir: (path) => {
      nodeJournalFs.removeDir(path);
      f.lock.owner = randomUUID(); // another process takes the lock while the delete runs
    },
  };
  assertFailure(migrate({ ...f.base(), fs: racing }), "lost-ownership");
  assert.equal(read(f), text, "the marker is not rewritten");
});
