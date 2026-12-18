// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: assignment calls take an explicit locks directory, wait-lock tests added.
import assert, { deepEqual, equal, throws } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import {
  claimAssignmentLock,
  waitForAssignmentLock,
  acquireProcessLock,
  claimProcessLock,
  ProcessLockOccupiedError,
  ProcessLockUnverifiableError,
  readLiveProcessLock,
  readManagerLockStatus,
  readOptionalProcessLockStatus,
  readProcessLockStatus,
} from "./lock.ts";

const metadataNames = [".DS_Store", "desktop.ini", "Thumbs.db", ".directory"];

const temporaryRoots: string[] = [];
after(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

function temporaryPath(): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-lock-"));
  temporaryRoots.push(root);
  return join(root, "lock");
}

test("claim wrapper publishes a complete claim and releases exactly", () => {
  const path = temporaryPath();
  try {
    const release = claimProcessLock(path);
    assertOccupied(path);
    equal(readdirSync(path).length, 1);
    release();
    throws(() => readdirSync(path), { code: "ENOENT" });
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("interrupted release does not strand the canonical lock", (t) => {
  const path = temporaryPath();
  const release = claimProcessLock(path);
  const originalRmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (directory: string) => {
    if (directory === path || directory.endsWith(".released"))
      throw new Error("simulated release interruption");
    return originalRmdir(directory);
  });
  syncBuiltinESMExports();
  let replacement: (() => void) | undefined;
  try {
    throws(release, /simulated release interruption/);
    throws(() => readdirSync(path), { code: "ENOENT" });
    replacement = claimProcessLock(path);
    assertOccupied(path);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("retired generation cleanup preserves a replacement owner", (t) => {
  const path = temporaryPath();
  const lease = acquireProcessLock(path);
  const originalRename = fs.renameSync;
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    originalRename(source, destination);
    if (source === path && destination.endsWith(".released"))
      replacement = acquireProcessLock(path);
  });
  syncBuiltinESMExports();
  try {
    lease.release();
    equal(replacement === undefined, false);
    deepEqual(readLiveProcessLock(path), replacement!.claim);
    assertOccupied(path);
    lease.release();
    deepEqual(readLiveProcessLock(path), replacement!.claim);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("acquireProcessLock returns an exact claim", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    deepEqual(lease.claim, { pid: process.pid, id: lease.claim.id });
    assertOccupied(path);
    lease.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("publication cleanup failure does not hide a successful claim", (t) => {
  const path = temporaryPath();
  t.mock.method(fs, "unlinkSync", () => {
    throw new Error("simulated publication cleanup failure");
  });
  syncBuiltinESMExports();
  let lease: ReturnType<typeof acquireProcessLock> | undefined;
  try {
    lease = acquireProcessLock(path);
    deepEqual(readLiveProcessLock(path), lease.claim);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      lease?.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("publication cleanup failure preserves the publication error", (t) => {
  const path = temporaryPath();
  const publicationError = new Error("simulated publication failure");
  const originalRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    if (destination === path) throw publicationError;
    return originalRename(source, destination);
  });
  t.mock.method(fs, "unlinkSync", () => {
    throw new Error("simulated publication cleanup failure");
  });
  syncBuiltinESMExports();
  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error === publicationError,
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("publication collision during release is reported as occupied", (t) => {
  const path = temporaryPath();
  const previousLease = acquireProcessLock(path);
  const originalRename = fs.renameSync;
  let released = false;
  t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    try {
      return originalRename(source, destination);
    } catch (error) {
      if (
        destination === path &&
        ["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
      ) {
        previousLease.release();
        released = true;
      }
      throw error;
    }
  });
  syncBuiltinESMExports();
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(released, true);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    replacement = acquireProcessLock(path);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("owner retirement after observation during acquisition is contention", (t) => {
  const path = temporaryPath();
  const lease = acquireProcessLock(path);
  const ownerPath = join(path, readdirSync(path)[0]!);
  const originalRead = fs.readFileSync;
  let retired = false;
  t.mock.method(fs, "readFileSync", (file: string, encoding: "utf8") => {
    if (file === ownerPath && !retired) {
      retired = true;
      lease.release();
    }
    return originalRead(file, encoding);
  });
  syncBuiltinESMExports();

  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(retired, true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("release of a newly observed owner during acquisition is contention", (t) => {
  const path = temporaryPath();
  const first = acquireProcessLock(path);
  const firstPath = join(path, readdirSync(path)[0]!);
  const originalRead = fs.readFileSync;
  let swapped = false;
  let second: ReturnType<typeof acquireProcessLock> | undefined;
  let secondPath: string | undefined;
  let secondReleased = false;
  t.mock.method(fs, "readFileSync", (file: string, encoding: "utf8") => {
    if (file === firstPath && !swapped) {
      swapped = true;
      first.release();
      second = acquireProcessLock(path);
      secondPath = join(path, readdirSync(path)[0]!);
    } else if (file === secondPath && !secondReleased) {
      secondReleased = true;
      second!.release();
    }
    return originalRead(file, encoding);
  });
  syncBuiltinESMExports();

  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(secondReleased, true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("a corrupt newly observed owner during acquisition stays unverifiable", (t) => {
  const path = temporaryPath();
  const first = acquireProcessLock(path);
  const firstPath = join(path, readdirSync(path)[0]!);
  const originalRead = fs.readFileSync;
  let swapped = false;
  let secondPath: string | undefined;
  t.mock.method(fs, "readFileSync", (file: string, encoding: "utf8") => {
    if (file === firstPath && !swapped) {
      swapped = true;
      first.release();
      acquireProcessLock(path);
      secondPath = join(path, readdirSync(path)[0]!);
      writeFileSync(secondPath, "not json");
    }
    return originalRead(file, encoding);
  });
  syncBuiltinESMExports();

  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockUnverifiableError,
    );
    assert(secondPath);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("replacement owner during acquisition remains protected", (t) => {
  const path = temporaryPath();
  const lease = acquireProcessLock(path);
  const ownerPath = join(path, readdirSync(path)[0]!);
  const originalRead = fs.readFileSync;
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  let intercepted = false;
  t.mock.method(fs, "readFileSync", (file: string, encoding: "utf8") => {
    if (file === ownerPath && !intercepted) {
      intercepted = true;
      lease.release();
      replacement = acquireProcessLock(path);
    }
    return originalRead(file, encoding);
  });
  syncBuiltinESMExports();

  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(intercepted, true);
    deepEqual(readLiveProcessLock(path), replacement!.claim);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.release();
      lease.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("Linux reused PID owner is recovered without exposing private identity", (t) => {
  if (process.platform !== "linux") return t.skip("Linux process identity");
  const path = temporaryPath();
  const id = randomUUID();
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const fields = stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(/\s+/);
  const actualTicks = fields[19]!;
  const differentTicks = actualTicks === "0" ? "1" : "0";
  try {
    mkdirSync(path, 0o700);
    writeFileSync(
      join(path, `${process.pid}-${id}`),
      JSON.stringify({
        pid: process.pid,
        id,
        linuxBirth: { bootId, startTicks: differentTicks },
      }),
    );
    const lease = acquireProcessLock(path);
    try {
      deepEqual(lease.claim, { pid: process.pid, id: lease.claim.id });
      deepEqual(readProcessLockStatus(path), {
        claim: lease.claim,
        live: true,
      });
    } finally {
      lease.release();
    }
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

// kill(pid, 0) fails with EPERM when the PID exists but belongs to another user. On Linux the
// recorded birth decides whether that process is the owner; without birth evidence it stays
// unverifiable (fail closed).
function seedEpermOwner(t: TestContext, startTicks?: string) {
  const path = temporaryPath();
  const id = randomUUID();
  const pid = process.pid;
  const record: Record<string, unknown> = { pid, id };
  if (startTicks !== undefined) {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    record.linuxBirth = { bootId, startTicks };
  }
  mkdirSync(path, 0o700);
  writeFileSync(join(path, `${pid}-${id}`), JSON.stringify(record));
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (target: number, signal?: string | number) => {
    if (target === pid && signal === 0)
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(target, signal);
  });
  return path;
}

function ownStartTicks(): string {
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  return stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(/\s+/)[19]!;
}

test("EPERM owner whose PID was reused by another user's process is recovered as stale on Linux", (t) => {
  if (process.platform !== "linux") return t.skip("Linux process identity");
  const actualTicks = ownStartTicks();
  const path = seedEpermOwner(t, actualTicks === "0" ? "1" : "0");
  try {
    const release = claimProcessLock(path);
    t.mock.restoreAll();
    deepEqual(readProcessLockStatus(path).live, true);
    release();
  } finally {
    t.mock.restoreAll();
  }
});

test("EPERM owner with matching Linux birth stays occupied", (t) => {
  if (process.platform !== "linux") return t.skip("Linux process identity");
  const path = seedEpermOwner(t, ownStartTicks());
  try {
    throws(
      () => claimProcessLock(path),
      (error: unknown) =>
        error instanceof ProcessLockOccupiedError &&
        !(error instanceof ProcessLockUnverifiableError),
    );
  } finally {
    t.mock.restoreAll();
  }
});

test("EPERM owner without birth evidence stays unverifiable (fail closed)", (t) => {
  const path = seedEpermOwner(t);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    throws(
      () => claimProcessLock(path),
      (error: unknown) => error instanceof ProcessLockUnverifiableError,
    );
  } finally {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
  }
});

test("a dead holder's PID reused by a root-owned process is recovered on Linux (real EPERM)", (t) => {
  if (process.platform !== "linux" || process.getuid?.() === 0)
    return t.skip("needs Linux and a non-root user, so that kill(1, 0) gives EPERM");
  const path = temporaryPath();
  const id = randomUUID();
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  mkdirSync(path, 0o700);
  // PID 1 is root's; its recorded start ticks differ from the real ones, so the claim is stale.
  writeFileSync(
    join(path, `1-${id}`),
    JSON.stringify({ pid: 1, id, linuxBirth: { bootId, startTicks: "1" } }),
  );
  const release = claimProcessLock(path);
  release();
});

test("release rejects a dangling owner symlink", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    const owner = readdirSync(path)[0]!;
    unlinkSync(join(path, owner));
    symlinkSync("missing-target", join(path, owner));
    throws(() => lease.release(), /Unable to verify .* ownership/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("release remains harmless when its owner entry is already removed", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    unlinkSync(join(path, readdirSync(path)[0]!));
    lease.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("claim wrapper retains atomic stale recovery after a crash", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRemoved: () => {
            throw new Error("simulated crash");
          },
        }),
      /simulated crash/,
    );
    throws(() => readdirSync(path), { code: "ENOENT" });

    const release = claimProcessLock(path);
    assertOccupied(path);
    release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("metadata does not affect live lock verification and is removed on release", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    for (const name of metadataNames) writeFileSync(join(path, name), "metadata");
    unlinkSync(join(path, "desktop.ini"));
    writeFileSync(join(path, "DESKTOP.INI"), "metadata");
    deepEqual(readProcessLockStatus(path), { claim: lease.claim, live: true });
    assertOccupied(path);
    lease.release();
    throws(() => readdirSync(path), { code: "ENOENT" });

    const reacquired = acquireProcessLock(path);
    reacquired.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("stale recovery removes metadata only after verifying the stale owner", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    for (const name of metadataNames) writeFileSync(join(path, name), "metadata");
    const release = claimProcessLock(path);
    assertOccupied(path);
    release();
    throws(() => readdirSync(path), { code: "ENOENT" });
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("an unverifiable lock throws the typed error, and an occupied one does not", () => {
  const path = temporaryPath();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, "metadata"), "metadata");
    throws(
      () => claimProcessLock(path),
      (error: unknown) =>
        error instanceof ProcessLockUnverifiableError && error.code === "PROCESS_LOCK_UNVERIFIABLE",
    );
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
  const live = temporaryPath();
  const release = claimProcessLock(live);
  try {
    throws(
      () => claimProcessLock(live),
      (error: unknown) =>
        error instanceof ProcessLockOccupiedError &&
        !(error instanceof ProcessLockUnverifiableError),
    );
  } finally {
    release();
    rmSync(live, { recursive: true, force: true });
  }
});

test("metadata alone and unsafe entries remain ambiguous", () => {
  for (const name of metadataNames) {
    const path = temporaryPath();
    try {
      mkdirSync(path, 0o700);
      writeFileSync(join(path, name), "metadata");
      throws(() => claimProcessLock(path), /Unable to verify/);
      throws(() => readProcessLockStatus(path), /Unable to verify/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
    for (const entry of ["symlink", "directory"]) {
      const unsafePath = temporaryPath();
      try {
        mkdirSync(unsafePath, 0o700);
        if (entry === "symlink") symlinkSync("missing", join(unsafePath, name));
        else mkdirSync(join(unsafePath, name));
        throws(() => claimProcessLock(unsafePath), /Unable to verify/);
        throws(() => readProcessLockStatus(unsafePath), /Unable to verify/);
      } finally {
        rmSync(unsafePath, { recursive: true, force: true });
      }
    }
  }
});

test("owner with a metadata symlink or unknown file is rejected", () => {
  for (const entry of ["symlink", "directory", "unknown"]) {
    const path = temporaryPath();
    const lease = acquireProcessLock(path);
    try {
      if (entry === "symlink") symlinkSync("missing", join(path, "desktop.ini"));
      else if (entry === "directory") mkdirSync(join(path, ".directory"));
      else writeFileSync(join(path, "unexpected"), "unknown");
      throws(() => readProcessLockStatus(path), /Unable to verify/);
      throws(() => lease.release(), /Unable to verify/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  }
});

test("stale recovery reports a concurrent claimant as occupied", () => {
  const path = temporaryPath();
  const id = randomUUID();
  let releaseConcurrent: (() => void) | undefined;
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRemoved: () => {
            releaseConcurrent = claimProcessLock(path);
          },
        }),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
  } finally {
    releaseConcurrent?.();
    rmSync(path, { recursive: true, force: true });
  }
});

test("stale recovery rejects malformed evidence without touching it", () => {
  const path = temporaryPath();
  const owner = "2147483647-stale";
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, owner), JSON.stringify({ pid: 2147483647, id: "stale" }));
    throws(() => claimProcessLock(path), /Unable to verify process lock/);
    deepEqual(readdirSync(path), [owner]);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("an empty lock directory is a retired generation and is recovered", () => {
  const path = temporaryPath();
  try {
    mkdirSync(path, 0o700);
    equal(readOptionalProcessLockStatus(path), undefined);
    throws(() => readProcessLockStatus(path), /Unable to verify/);
    const release = claimProcessLock(path);
    assertOccupied(path);
    release();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("an empty lock directory with unsafe mode fails closed for integrity-verified locks", (t) => {
  if (!process.getuid) return t.skip("POSIX ownership and mode checks only");
  const path = temporaryPath();
  try {
    mkdirSync(path, 0o700);
    chmodSync(path, 0o777);
    throws(() => acquireProcessLock(path, { verifyIntegrity: true }), /Unable to verify/);
    throws(() => readManagerLockStatus(path), /Unable to verify/);
    lstatSync(path);
    chmodSync(path, 0o700);
    acquireProcessLock(path, { verifyIntegrity: true }).release();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("readLiveProcessLock returns a valid live claim", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    deepEqual(readLiveProcessLock(path), lease.claim);
    lease.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("readLiveProcessLock rejects a dead PID", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    deepEqual(readProcessLockStatus(path), {
      claim: { pid: 2147483647, id },
      live: false,
    });
    throws(() => readLiveProcessLock(path), /Unable to verify/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("readLiveProcessLock rejects a malformed owner", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(
      join(path, `${process.pid}-${id}`),
      JSON.stringify({ pid: process.pid, id, unexpected: true }),
    );
    throws(() => readProcessLockStatus(path), /Unable to verify/);
    throws(() => readLiveProcessLock(path), /Unable to verify/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("readLiveProcessLock rejects empty and multiple owners", () => {
  for (const owners of [[], [`${process.pid}-${randomUUID()}`, `${process.pid}-${randomUUID()}`]]) {
    const path = temporaryPath();
    try {
      mkdirSync(path, 0o700);
      for (const owner of owners)
        writeFileSync(
          join(path, owner),
          JSON.stringify({
            pid: process.pid,
            id: owner.slice(owner.indexOf("-") + 1),
          }),
        );
      throws(() => readLiveProcessLock(path), /Unable to verify/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  }
});

function assertOccupied(path: string): void {
  throws(
    () => claimProcessLock(path),
    (error: unknown) => {
      return error instanceof ProcessLockOccupiedError;
    },
  );
}

test("waitForAssignmentLock acquires once the holder releases", async () => {
  const locks = mkdtempSync(join(tmpdir(), "pelegate-wait-"));
  try {
    const release = claimAssignmentLock(locks, "mailbox-a");
    setTimeout(release, 30);
    const acquired = await waitForAssignmentLock(locks, "mailbox-a", {
      waitMs: 5000,
      pollMs: 5,
    });
    equal(typeof acquired, "function");
    acquired!();
  } finally {
    rmSync(locks, { recursive: true, force: true });
  }
});

test("waitForAssignmentLock returns undefined after waitMs while the lock stays held", async () => {
  const locks = mkdtempSync(join(tmpdir(), "pelegate-wait-"));
  const release = claimAssignmentLock(locks, "mailbox-b");
  try {
    const started = performance.now();
    equal(
      await waitForAssignmentLock(locks, "mailbox-b", {
        waitMs: 50,
        pollMs: 5,
      }),
      undefined,
    );
    equal(performance.now() - started >= 40, true);
  } finally {
    release();
    rmSync(locks, { recursive: true, force: true });
  }
});

test("waitForAssignmentLock honors abort", async () => {
  const locks = mkdtempSync(join(tmpdir(), "pelegate-wait-"));
  const release = claimAssignmentLock(locks, "mailbox-c");
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(
      waitForAssignmentLock(locks, "mailbox-c", { waitMs: 5000, pollMs: 5 }, controller.signal),
      { name: "AbortError" },
    );
  } finally {
    release();
    rmSync(locks, { recursive: true, force: true });
  }
});

test("assignment locks for different mailboxes are independent", () => {
  const locks = mkdtempSync(join(tmpdir(), "pelegate-wait-"));
  try {
    const first = claimAssignmentLock(locks, "one");
    const second = claimAssignmentLock(locks, "two");
    throws(() => claimAssignmentLock(locks, "one"), ProcessLockOccupiedError);
    first();
    second();
  } finally {
    rmSync(locks, { recursive: true, force: true });
  }
});

for (const [stage, afterListing] of [
  ["before listing", false],
  ["after listing", true],
] as const) {
  test(`stale recovery treats owner retirement ${stage} observation as contention`, (t) => {
    const path = temporaryPath();
    const id = randomUUID();
    const originalReaddir = fs.readdirSync;
    let listings = 0;
    t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] !== path || ++listings !== 2) return originalReaddir(...args);
      if (!afterListing) rmSync(path, { recursive: true, force: true });
      const entries = originalReaddir(...args);
      if (afterListing) rmSync(path, { recursive: true, force: true });
      return entries;
    });
    syncBuiltinESMExports();
    try {
      mkdirSync(path, 0o700);
      writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
      throws(
        () => claimProcessLock(path),
        (error: unknown) => error instanceof ProcessLockOccupiedError,
      );
      equal(listings, afterListing ? 3 : 2);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(dirname(path), { recursive: true, force: true });
    }
  });
}

test("a crash between retiring the stale owner and removing the directory strands nothing", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRetired: () => {
            throw new Error("simulated crash");
          },
        }),
      /simulated crash/,
    );
    deepEqual(readdirSync(path), []);
    // Optional readers see no holder; only the claim-returning readers fail closed.
    equal(readManagerLockStatus(path), undefined);
    equal(readOptionalProcessLockStatus(path), undefined);
    throws(() => readLiveProcessLock(path), /Unable to verify/);
    claimProcessLock(path)();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("stale recovery never retires a replacement generation", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const original = fs.unlinkSync;
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  let competitorActed = false;
  t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
    // A second recoverer verified the same stale claim and finishes first.
    if (!competitorActed && String(args[0]) === join(path, `2147483647-${id}`)) {
      competitorActed = true;
      original(...args);
      fs.rmdirSync(path);
      replacement = acquireProcessLock(path);
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () => claimProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(competitorActed, true);
    deepEqual(readProcessLockStatus(path), { claim: replacement!.claim, live: true });
    replacement!.release();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("a second recoverer that verified the same stale claim cannot displace the first's live claim", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const stale = `2147483647-${id}`;
  const originalRead = fs.readFileSync;
  let first: ReturnType<typeof acquireProcessLock> | undefined;
  let ran = false;
  // The outer recoverer reads the stale claim, then the inner one recovers and publishes before the outer acts.
  t.mock.method(fs, "readFileSync", (file: string, encoding: "utf8") => {
    const content = originalRead(file, encoding);
    if (!ran && file === join(path, stale)) {
      ran = true;
      first = acquireProcessLock(path);
    }
    return content;
  });
  syncBuiltinESMExports();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, stale), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () => claimProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    t.mock.restoreAll();
    syncBuiltinESMExports();
    deepEqual(readProcessLockStatus(path), { claim: first!.claim, live: true });
    first!.release();
    throws(() => readdirSync(path), { code: "ENOENT" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("a competing acquisition at the tombstone yields exactly one lease", () => {
  const path = temporaryPath();
  const id = randomUUID();
  let competitor: ReturnType<typeof acquireProcessLock> | undefined;
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRetired: () => {
            competitor = acquireProcessLock(path);
          },
        }),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    deepEqual(readProcessLockStatus(path), { claim: competitor!.claim, live: true });
    competitor!.release();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("rmdir failures during recovery cleanup end as contention, other failures as recovery errors", (t) => {
  const original = fs.rmdirSync;
  for (const [code, occupied] of [
    ["EPERM", true],
    ["EBUSY", true],
    ["ENOTEMPTY", true],
    ["EIO", false],
  ] as const) {
    const path = temporaryPath();
    const id = randomUUID();
    t.mock.method(fs, "rmdirSync", (...args: Parameters<typeof fs.rmdirSync>) => {
      if (String(args[0]) === path) throw Object.assign(new Error(code), { code });
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      mkdirSync(path, 0o700);
      writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
      // POSIX may publish over the empty directory; Windows cannot. Neither errors.
      if (occupied) {
        try {
          claimProcessLock(path)();
        } catch (error) {
          if (!(error instanceof ProcessLockOccupiedError)) throw error;
        }
      } else throws(() => claimProcessLock(path), /Unable to recover/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("an unlink failure other than ENOENT while retiring the stale owner is a recovery error", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const original = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
    if (String(args[0]).startsWith(path)) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(() => claimProcessLock(path), /Unable to recover process lock/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("stale recovery never moves the canonical directory", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const original = fs.renameSync;
  const moved: string[] = [];
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[0]) === path) moved.push(String(args[1]));
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    const lease = acquireProcessLock(path);
    deepEqual(moved, [], "the stale claim was relocated instead of retired in place");
    lease.release();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("no lock code path publishes an empty canonical directory", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const originalMkdir = fs.mkdirSync;
  const originalRename = fs.renameSync;
  t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof fs.mkdirSync>) => {
    if (String(args[0]) === path) throw new Error("canonical directory created empty");
    return originalMkdir(...args);
  });
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[1]) === path && fs.readdirSync(String(args[0])).length === 0)
      throw new Error("empty directory renamed onto the canonical path");
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    claimProcessLock(path)();
    originalMkdir(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    claimProcessLock(path)();
    originalMkdir(path, 0o700);
    claimProcessLock(path)();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

// Systematic interleaving: run competing acquisitions at every fs operation inside a stale
// recovery (and, nested, inside the competitor's own recovery), so two or three actors have
// verified the same stale claim. At most one may hold a lease, and nothing may be stranded.
test("stale recovery interleaved with competing recoverers never yields two leases or a stranded lock", (t) => {
  const names = ["readdirSync", "readFileSync", "renameSync", "unlinkSync", "rmdirSync"] as const;
  const originals = Object.fromEntries(names.map((name) => [name, fs[name]])) as Record<
    (typeof names)[number],
    (...args: unknown[]) => unknown
  >;
  const path = temporaryPath();
  const stale = `2147483647-${randomUUID()}`;
  const actors: { count: number }[] = [];
  let plan: number[] = [];
  let leases: ReturnType<typeof acquireProcessLock>[] = [];
  // The most fs operations seen at each nesting depth in the current run.
  let ops: number[] = [];
  const setup = () => {
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, 0o700);
    writeFileSync(join(path, stale), JSON.stringify({ pid: 2147483647, id: stale.slice(11) }));
  };
  const actor = () => {
    actors.push({ count: 0 });
    try {
      leases.push(acquireProcessLock(path));
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError)) throw error;
    } finally {
      actors.pop();
    }
  };
  for (const name of names)
    t.mock.method(fs, name, (...args: unknown[]) => {
      const depth = actors.length - 1;
      if (depth >= 0 && String(args[0]).startsWith(dirname(path))) {
        const self = actors[depth]!;
        ops[depth] = Math.max(ops[depth] ?? 0, self.count + 1);
        if (self.count++ === plan[depth]) actor();
      }
      return originals[name]!(...args);
    });
  syncBuiltinESMExports();
  try {
    const run = (next: number[]) => {
      plan = next;
      leases = [];
      ops = [];
      setup();
      actor();
      equal(leases.length <= 1, true, `two leases for plan ${JSON.stringify(next)}`);
      for (const lease of leases.splice(0)) lease.release();
      // Nothing may be stranded: after every lease is released a fresh claim succeeds.
      claimProcessLock(path)();
      return ops;
    };
    const total = run([])[0] ?? 0;
    equal(total > 5, true, "fs operations of a recovery were not observed");
    // A step past the last operation an actor makes never starts the next actor, so that run
    // repeats the shorter plan exactly. Each depth is bounded by the operations the run one
    // level up observed at that depth, which covers every distinct interleaving once.
    for (let k = 0; k < total; k++) {
      const second = run([k])[1] ?? 0;
      for (let j = 0; j < second; j++) {
        const third = run([k, j])[2] ?? 0;
        for (let l = 0; l < third; l++) run([k, j, l]);
      }
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});
