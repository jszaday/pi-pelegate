// Crash tests for the writer side of the change journal (design section 8, #254), with real child
// processes killed at a known point: a torn notice, a record with no notice, and each step of a
// rotation. After every kill the notices written before it are all readable, and a fresh process
// opens a new series and carries on.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { KINDS } from "../../src/kinds/registry.ts";
import { journalSeriesLockPath } from "../../src/store/journal-notifier.ts";
import { claimProcessLock } from "../../src/store/lock.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { readJournal, readRegistry } from "../support/journal-notices.ts";
import { FakeClock } from "../support/fake-clock.ts";
import { settingsWith } from "../support/store-fixtures.ts";

const WORKER = new URL("./support/journal-writer-worker.ts", import.meta.url).pathname;
const HOST = "host-a";

const roots: string[] = [];
const live = new Set<ChildProcess>();
after(() => {
  for (const child of live) child.kill("SIGKILL");
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const dataRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-journal-crash-"));
  roots.push(root);
  return root;
};

function run(job: Record<string, unknown>): { child: ChildProcess; line: Promise<string> } {
  const child = spawn(process.execPath, [WORKER, JSON.stringify(job)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.add(child);
  let text = "";
  let stderr = "";
  child.stderr!.on("data", (d: Buffer) => (stderr += String(d)));
  const line = new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", (d: Buffer) => {
      text += String(d);
      const end = text.indexOf("\n");
      if (end >= 0) resolve(text.slice(0, end));
    });
    child.on("exit", (code) =>
      reject(new Error(`worker exited (${code}) before reporting: ${stderr}`)),
    );
  });
  return { child, line };
}

async function killed(child: ChildProcess): Promise<void> {
  const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await done;
  live.delete(child);
  assert.equal(child.pid !== undefined && isAlive(child.pid), false, "the worker is gone");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const appendedOf = (line: string) => Number(/appended=(\d+)/.exec(line)![1]);

/** A fresh process opens a new series and writes five notices. */
async function recover(root: string, expectSeries: number): Promise<void> {
  const { line } = run({ mode: "clean", dataRoot: root, count: 5 });
  assert.match(await line, /^done appended=5$/);
  assert.equal(readJournal(root).length, expectSeries, "the restart used a new series");
}

test("a notice torn by a crash costs only itself: earlier notices read, the series never grows again, a restart opens a new series", async () => {
  const root = dataRoot();
  const { child, line } = run({ mode: "torn", dataRoot: root, after: 10 });
  const reached = await line;
  assert.match(reached, /^reached torn/);
  assert.equal(appendedOf(reached), 10);
  await killed(child);
  const [crashed] = readJournal(root);
  assert.equal(crashed!.notices.length, 10, "every complete notice is readable");
  assert.ok(crashed!.notices.every((n) => n.kind === "record"));
  assert.equal(crashed!.tornBytes, 7, "the torn prefix is the tail");
  await recover(root, 2);
  const series = readJournal(root);
  const old = series.find((s) => s.series === crashed!.series)!;
  assert.equal(old.notices.length, 10, "the crashed series is unchanged by the restart");
  assert.equal(old.tornBytes, 7);
  assert.equal(series.find((s) => s.series !== crashed!.series)!.notices.length, 5);
});

test("a crash after the durable write and before the notice leaves the record, unannounced and intact", async () => {
  const root = dataRoot();
  const { child, line } = run({ mode: "unannounced", dataRoot: root });
  assert.match(await line, /^reached before-notice/);
  await killed(child);
  const store = new FileMailboxStore({
    mailboxRoot: join(root, "mailboxes"),
    peersRoot: join(root, "peers"),
    locksDir: join(root, "locks"),
    kinds: KINDS,
    settings: () => settingsWith(),
    clock: new FakeClock(1700000000000),
  });
  const mailbox = store.locate("scope-session", "worker");
  assert.equal(store.list(mailbox, ["request"]).length, 1, "the record is durable");
  assert.deepEqual(
    readJournal(root).flatMap((s) => s.notices),
    [],
    "and no notice names it, which the reconcile scan finds",
  );
});

const STEPS = [
  ["after-temp", [1], true],
  ["after-link", [1, 2], true],
  ["before-adopt", [1, 2], false],
] as const;

for (const [blockAt, segments, tempLeft] of STEPS) {
  test(`rotation crashed at ${blockAt}: no notice is lost and a restart opens a new series`, async () => {
    const root = dataRoot();
    const { child, line } = run({ mode: "rotate", dataRoot: root, blockAt });
    const reached = await line;
    assert.match(reached, new RegExp(`^reached ${blockAt}`));
    const before = appendedOf(reached);
    assert.ok(before > 100, `a rotation after ${before} notices`);
    await killed(child);
    const [crashed] = readJournal(root);
    assert.deepEqual(crashed!.segments, segments);
    assert.equal(crashed!.notices.length, before, "every notice before the rotation is readable");
    assert.deepEqual(
      crashed!.notices.map((n) => (n.kind === "record" ? n.seq : -1)),
      Array.from({ length: before }, (_, i) => i + 1),
    );
    const seriesDir = join(
      root,
      "journal",
      readdirSync(join(root, "journal")).find((n) => /^[0-9a-f]{32}$/.test(n))!,
      HOST,
      crashed!.series,
    );
    assert.equal(
      readdirSync(seriesDir).some((n) => n.endsWith(".tmp")),
      tempLeft,
      "temporary header file",
    );
    assert.equal(
      readRegistry(root).length,
      1,
      "the dead writer's presence record stays for the sweep (#256)",
    );
    await recover(root, 2);
  });
}

test("a crashed writer's series lock is retired by the next claimant on this host (the sweep's premise)", async () => {
  const root = dataRoot();
  const { child, line } = run({ mode: "torn", dataRoot: root, after: 3 });
  await line;
  await killed(child);
  const [crashed] = readJournal(root);
  const lock = journalSeriesLockPath(join(root, "locks"), HOST, crashed!.series);
  assert.equal(existsSync(lock), true, "the lock outlived the process");
  claimProcessLock(lock, { name: "probe", owner: { runId: randomUUID(), hostId: HOST } })();
});
