// The follower's early polls (#310, docs/design-mailbox-journal.md section 5.4): a same-host watch on
// the journal's directories that polls before the caller's timer, coalesces a burst into one poll,
// falls back to the poll on a watch failure without spinning, and is never needed for correctness.
// The real-watch tests use node's fs.watch on a temporary directory and a fake clock, so "before the
// poll interval" means the clock never reached mailbox.watchFallbackPollMs; the others inject a
// stand-in watch to drive events and failures exactly.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once, type EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import {
  appendWakesEarly,
  EPOCH,
  HOST,
  journalDir,
  mailboxName,
  notice,
  openSeries,
  writeMarker,
} from "../../test/support/journal-series-fixtures.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { waitFor } from "../../test/support/wait.ts";
import type { JournalBatch } from "../ports/journal-follower.ts";
import type { Clock } from "../ports/runtime.ts";
import {
  createJournalFollower,
  type FsWatch,
  nodeWatchDir,
  type WatchDir,
  watchDirWith,
} from "./journal-follower.ts";

const settings = settingsWith();
const POLL_MS = settings.mailbox.watchFallbackPollMs;
const MIN_MS = settings.journal.wakeMinIntervalMs;

function build(dir: string, watchDir?: WatchDir) {
  const clock = new FakeClock(1700000000000);
  const logger = new CapturingLogger();
  const follower = createJournalFollower({
    journalDir: dir,
    settings: () => settings,
    clock,
    logger,
    ...(watchDir ? { watchDir } : {}),
  });
  const batches: JournalBatch[] = [];
  follower.subscribe((b) => batches.push(b));
  return { follower, clock, logger, batches };
}

/** A stand-in watch: records every watch set up, lets the test fire events and errors. */
function standIn() {
  interface Watch {
    dir: string;
    onEvent: () => void;
    onError: (error: unknown) => void;
    closed: boolean;
  }
  const all: Watch[] = [];
  let fail: ((dir: string) => unknown) | undefined;
  const watchDir: WatchDir = (dir, onEvent, onError) => {
    const error = fail?.(dir);
    all.push({ dir, onEvent, onError, closed: Boolean(error) });
    if (error) throw error;
    const w = all.at(-1)!;
    return { close: () => void (w.closed = true) };
  };
  return {
    watchDir,
    all,
    open: (dir: string) => all.filter((w) => w.dir === dir && !w.closed),
    openDirs: () => all.filter((w) => !w.closed).map((w) => w.dir),
    attempts: (dir: string) => all.filter((w) => w.dir === dir).length,
    failWith: (f: ((dir: string) => unknown) | undefined) => void (fail = f),
  };
}

const errno = (code: string) => Object.assign(new Error(`${code}: watch failed`), { code });

const sleepReal = (ms: number) => new Promise((r) => setTimeout(r, ms));

const named = (batches: JournalBatch[]) => batches.flatMap((b) => b.changed.map((c) => c.mailbox));

const seriesDir = (dir: string, series: string) => join(dir, EPOCH, HOST, series);

/** Runs the early polls the follower scheduled; it has no other timer, so nothing else can run. */
function runEarlyPolls(clock: FakeClock): void {
  for (let i = 0; i < 8 && clock.pending > 0; i++) clock.advance(MIN_MS);
}

/**
 * Writes until `mailbox` is delivered, running only early polls, and checks it came before the
 * caller's poll interval. The write repeats, as `eventually` does in store/mailbox.test.ts, because
 * a watch set up microseconds before the first write may miss it (FSEvents on macOS); each repeat
 * moves the fake clock only by the early polls it caused.
 */
async function deliveredEarly(
  clock: FakeClock,
  batches: JournalBatch[],
  mailbox: string,
  write: () => void,
): Promise<void> {
  const start = clock.now();
  const deadline = Date.now() + 5000;
  while (!named(batches).includes(mailbox)) {
    if (Date.now() > deadline)
      throw new Error(`no fs event woke the follower within 5 s for ${mailbox}`);
    write();
    await sleepReal(10);
    runEarlyPolls(clock);
  }
  assert.ok(clock.now() - start < POLL_MS, "delivered before the caller's poll interval");
}

/**
 * Runs the early polls that the setup's own events cause, until none come for a while: FSEvents on
 * macOS reports a series made just before its watch some milliseconds later (#323), and such an
 * event must not be what a test credits to its write.
 * TODO(#449): an event later than the quiet spell is still credited to the write; waiting for a
 * sentinel file on each watch instead made these tests fail under load.
 */
async function settleSetup(clock: FakeClock): Promise<void> {
  const deadline = Date.now() + 5000;
  for (let quiet = 0; quiet < 5 && Date.now() < deadline;) {
    await sleepReal(20);
    if (clock.pending === 0) quiet++;
    else {
      quiet = 0;
      runEarlyPolls(clock);
    }
  }
  assert.equal(clock.pending, 0, "the setup's events settled");
}

// Where an append wakes the follower (Linux, `APPEND_WAKES_EARLY`), the append is read before the
// caller's poll; elsewhere (macOS: FSEvents does not report appends to an open file) it is read by
// the caller's poll, and this checks only that. The setup's events are let settle first, so on
// either platform nothing but the append can be what woke the follower.
// Mutation: the watch event does not wake the follower (`() => this.#wake()` replaced by a no-op), or
// the hold sets up no watch (`#attach` not called from poll): the append is never delivered early.
test("a write on this host wakes the follower before its poll interval, with the real fs.watch", async (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const { follower, clock, batches } = build(dir);
  t.after(() => follower.close());
  const release = follower.wakeOnChange();
  follower.poll(); // the baseline, which sets up the watches
  // The watches it added poll once more, for a write between the read and the watch.
  assert.equal(clock.pending, 1, "one early poll after the watches were added");
  clock.advance(MIN_MS);
  assert.equal(clock.pending, 0, "a poll that added no watch schedules nothing");

  await settleSetup(clock);
  assert.ok(!named(batches).includes(mailboxName(1)));

  if (appendWakesEarly) {
    await deliveredEarly(clock, batches, mailboxName(1), () => a.append(notice(mailboxName(1))));
  } else {
    a.append(notice(mailboxName(1)));
    await sleepReal(20);
    runEarlyPolls(clock);
    follower.poll();
    assert.ok(named(batches).includes(mailboxName(1)), "the caller's poll reads the append");
  }

  // Its own reads raise no event, so a quiet journal does not keep polling: over 200 ms, at most
  // one more poll (an event of the last write that arrived after the poll that read it).
  await sleepReal(20);
  runEarlyPolls(clock);
  const before = batches.length;
  for (let i = 0; i < 10; i++) {
    await sleepReal(20);
    runEarlyPolls(clock);
  }
  assert.ok(batches.length - before <= 1, "reading the journal does not keep waking the follower");
  release();
});

// Mutation: host directories left out of `#watchDirs`: the new series is found only by a later poll.
test("a new series on this host is found and read early, through the host directory's watch", async (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const { follower, clock, batches } = build(dir);
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS);
  await settleSetup(clock);

  // The series directory's creation wakes a poll that finds the series and reads it from byte 0;
  // the watch it then adds on the series polls once more, in case of a write in between.
  let b: ReturnType<typeof openSeries> | undefined;
  t.after(() => b?.close());
  await deliveredEarly(clock, batches, mailboxName(2), () => {
    b ??= openSeries(dir, "b");
    b.append(notice(mailboxName(2)));
  });
});

// The review's repro (#310): on Linux a removed directory reports `rename` with its own name and
// never `error`, so the watch on a host directory removed and made again stayed on the dead inode
// and the new series in it waited for the poll. #256's sweep removes emptied host directories.
// Mutation: `nodeWatchDir` reports no error for its own name: the series in the new directory is
// never read early (this test times out).
test("a host directory removed and made again at the same path is watched again", async (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const { follower, clock, batches } = build(dir);
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS);
  await settleSetup(clock);
  a.close();
  const host = join(dir, EPOCH, HOST);
  rmSync(host, { recursive: true, force: true });
  mkdirSync(host);
  // The removal's events wake polls that follow the listing (series a vanished).
  await settleSetup(clock);
  let b: ReturnType<typeof openSeries> | undefined;
  t.after(() => b?.close());
  await deliveredEarly(clock, batches, mailboxName(5), () => {
    b ??= openSeries(dir, "b");
    b.append(notice(mailboxName(5)));
  });
});

/** A stand-in for node's fs.watch that lets a test replay another platform's events. */
function replayWatch() {
  const listeners = new Map<string, (event: string, name: string | null) => void>();
  const starts = new Map<string, number>();
  const fsWatch: FsWatch = (dir, _options, listener) => {
    listeners.set(dir, listener);
    starts.set(dir, (starts.get(dir) ?? 0) + 1);
    return { on: () => undefined, close: () => void listeners.delete(dir) };
  };
  return {
    fsWatch,
    fire: (dir: string, event: string, name: string) => listeners.get(dir)?.(event, name),
    starts: (dir: string) => starts.get(dir) ?? 0,
  };
}

// #323: on macOS FSEvents reports `rename` with a watched directory's own name while it is still
// there (the late report of its creation), and treating that as removed set the watch up again,
// which rebuilds the shared FSEvents stream and loses events. Replayed here on any platform.
// Mutations: the identity check in `watchDirWith` removed (every own-name rename is not found): the
// live directory is watched twice. Birth time left out of `dirIdentity`: on a file system that
// reuses the inode at once (ext4 does), the directory made again keeps the dead watch.
test("a rename with a watched directory's own name sets the watch up again only if the directory was replaced", async (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const r = replayWatch();
  const { follower, clock, logger } = build(dir, watchDirWith(r.fsWatch));
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS);
  const host = join(dir, EPOCH, HOST);
  assert.equal(r.starts(host), 1);

  r.fire(host, "rename", HOST);
  runEarlyPolls(clock);
  follower.poll();
  assert.equal(r.starts(host), 1, "the directory is still there: the watch stays");

  a.close();
  rmSync(host, { recursive: true, force: true });
  mkdirSync(host);
  r.fire(host, "rename", HOST);
  runEarlyPolls(clock);
  follower.poll();
  assert.equal(r.starts(host), 2, "a directory made again at the path is watched again");
  assert.deepEqual(logger.at("warn"), [], "absent is not a warning");
});

// Mutations: the `#wakeTimer !== undefined` guard in `#wake` removed (one poll per event); the
// cancel of the pending early poll at the start of `poll` removed (a timer poll then a redundant one).
test("a burst of events costs one poll, and a poll run meanwhile absorbs the pending one", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const w = standIn();
  const { follower, clock, batches } = build(dir, w.watchDir);
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS);
  const [watch] = w.open(seriesDir(dir, "a"));
  assert.ok(watch, "the series directory is watched");

  let before = batches.length;
  for (let i = 0; i < 10; i++) watch.onEvent();
  assert.equal(clock.pending, 1, "ten events, one pending poll");
  clock.advance(MIN_MS);
  assert.equal(batches.length - before, 1, "one poll for the burst");

  // An event, then the caller's own poll before the early one ran: that poll covers it.
  clock.advance(MIN_MS);
  before = batches.length;
  watch.onEvent();
  follower.poll();
  clock.advance(MIN_MS);
  assert.equal(batches.length - before, 1, "the caller's poll replaced the early one");
  assert.equal(clock.pending, 0);
});

// Mutation: the delay in `#wake` set to 0 (no spacing): the early poll is due at once.
test("an early poll waits out journal.wakeMinIntervalMs after the last poll, and no longer", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const w = standIn();
  const { follower, clock } = build(dir, w.watchDir);
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS); // the early poll for the added watches
  const polledAt = clock.now();
  clock.advance(10);
  w.open(seriesDir(dir, "a"))[0]!.onEvent();
  assert.equal(clock.nextDue(), polledAt + MIN_MS, "spaced from the last poll");
  clock.advance(MIN_MS);
  clock.advance(5 * MIN_MS);
  w.open(seriesDir(dir, "a"))[0]!.onEvent();
  assert.equal(clock.nextDue(), clock.now(), "a quiet follower polls at once");
});

// Mutations: `#watchFailed` schedules a poll (`this.#wake()` added): a pending timer after the error;
// it logs on every failure (`#warnOnce` replaced by a plain warn): two lines; the directory left
// out of the line; it sets no retry time:
// the next poll tries again at once; it never retries (`#watchRetryAt` entry kept for good): no
// attempt after the interval; the failed watch is left open (no close): the watch is still open.
test("a watch that fails falls back to the poll, logs once, does not spin and is retried after the poll interval", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const w = standIn();
  const { follower, clock, logger, batches } = build(dir, w.watchDir);
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS);
  const sdir = seriesDir(dir, "a");
  const [watch] = w.open(sdir);

  // Fails later (an error event), as a watch whose directory became unreadable.
  watch!.onError(errno("EACCES"));
  assert.equal(watch!.closed, true, "the failed watch is closed");
  assert.equal(clock.pending, 0, "a failure schedules no poll");
  assert.equal(logger.at("warn").length, 1);
  // It names the directory, so the line says where to look.
  assert.ok(logger.at("warn")[0]!.message.includes(`watch on ${sdir} failed (EACCES`));

  // The caller's poll still delivers, and does not retry the watch within the interval.
  a.append(notice(mailboxName(3)));
  follower.poll();
  assert.deepEqual(named(batches.slice(-1)), [mailboxName(3)], "delivered by the poll");
  assert.equal(w.attempts(sdir), 1, "not retried within mailbox.watchFallbackPollMs");
  assert.equal(clock.pending, 0, "still nothing scheduled: no spin");

  // Cannot be set up at all (the inotify watch limit): the same path, and the same single line.
  w.failWith((d) => (d === sdir ? errno("ENOSPC") : undefined));
  clock.advance(POLL_MS);
  follower.poll();
  assert.equal(w.attempts(sdir), 2, "retried once the interval passed");
  assert.equal(w.open(sdir).length, 0);
  assert.equal(logger.at("warn").length, 2, "a new cause is logged once");
  clock.advance(POLL_MS);
  follower.poll();
  clock.advance(POLL_MS);
  follower.poll();
  assert.equal(w.attempts(sdir), 4, "one attempt per interval, no more");
  assert.equal(logger.at("warn").length, 2, "a recurring cause is not logged again");

  // It pins nothing: once the watch can be set up again, events wake the follower again.
  w.failWith(undefined);
  clock.advance(POLL_MS);
  follower.poll(); // adds the watch, and polls early once for it
  clock.advance(MIN_MS);
  assert.equal(w.open(sdir).length, 1, "watched again");
  const before = batches.length;
  w.open(sdir)[0]!.onEvent();
  clock.advance(MIN_MS);
  assert.equal(batches.length - before, 1, "an event polls early again");
});

// Mutation: an absent directory treated as a failure (the `isNotFound` return in `#watchFailed`
// removed): logged, and not retried until mailbox.watchFallbackPollMs.
test("a directory that does not exist yet is watched as soon as a poll finds it, without a warning", (t) => {
  const dir = journalDir(t); // not created: no journal yet
  const w = standIn();
  w.failWith((d) => (d === dir ? errno("ENOENT") : undefined));
  const { follower, clock, logger, batches } = build(dir, w.watchDir);
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  assert.equal(batches.at(-1)?.active, false);
  w.failWith(undefined);
  writeMarker(dir);
  follower.poll(); // the caller's timer: the journal exists now
  assert.equal(w.open(dir).length, 1, "the journal directory is watched at once");
  clock.advance(MIN_MS);
  // Removed under its watch (an error event for a missing directory): retried at the next poll.
  w.open(dir)[0]!.onError(errno("ENOENT"));
  assert.equal(w.open(dir).length, 0);
  follower.poll();
  assert.equal(w.open(dir).length, 1, "watched again at the next poll, with no wait");
  assert.equal(logger.at("warn").length, 0, "an absent directory is never a warning");
  assert.equal(clock.pending > 0, true, "the new watch polls early once");
});

// Mutation: the hold check in `poll` removed (`this.#holds > 0 &&`): watches are set up for a
// follower nobody asked to wake.
test("without a hold there is no watch and the poll alone delivers; with a watch that never fires too", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const unheld = standIn();
  const plain = build(dir, unheld.watchDir);
  t.after(() => plain.follower.close());
  const silent = standIn();
  const held = build(dir, silent.watchDir);
  t.after(() => held.follower.close());
  held.follower.wakeOnChange();
  plain.follower.poll();
  held.follower.poll();
  held.clock.advance(MIN_MS);
  a.append(notice(mailboxName(4)));
  plain.follower.poll();
  held.follower.poll();
  assert.equal(unheld.all.length, 0, "no watch without a hold");
  assert.equal(plain.clock.pending, 0, "and no timer");
  assert.deepEqual(named(plain.batches), [mailboxName(4)]);
  assert.ok(silent.all.length > 0, "the held one watches");
  assert.deepEqual(named(held.batches), [mailboxName(4)], "a watch that never fires loses nothing");
});

// Mutations: `#unwatch` does not close the watches, or does not cancel the pending early poll; the
// retired check left out of `#watchDirs` (a retired series stays watched).
test("watches follow what the poll found and close with the last hold, and a retired series is not watched", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const w = standIn();
  const { follower, clock } = build(dir, w.watchDir);
  t.after(() => follower.close());
  const first = follower.wakeOnChange();
  const second = follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS);
  const sdir = seriesDir(dir, "a");
  assert.deepEqual(
    w.openDirs().sort(),
    [dir, join(dir, EPOCH), join(dir, EPOCH, HOST), sdir].sort(),
  );

  // Quiet past journal.registryStaleMs with no presence record: its writer is gone.
  clock.advance(settings.journal.registryStaleMs + 1);
  follower.poll();
  assert.equal(w.open(sdir).length, 0, "a retired series is not watched");
  assert.equal(w.open(join(dir, EPOCH, HOST)).length, 1, "its host still is, for new series");

  w.open(dir)[0]!.onEvent();
  assert.equal(clock.pending, 1);
  first();
  first(); // a second call of the same release does nothing
  assert.ok(w.openDirs().length > 0, "one hold remains");
  second();
  assert.deepEqual(w.openDirs(), [], "the last release closes every watch");
  assert.equal(clock.pending, 0, "and cancels the pending poll");
});

// Mutation: `this.#watchers.clear()` removed from `#unwatch`: the closed watches still count as set
// up, so the second hold opens none.
test("a hold taken after the last one ended watches again, and its events poll early", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const w = standIn();
  const { follower, clock, batches } = build(dir, w.watchDir);
  t.after(() => follower.close());
  const release = follower.wakeOnChange();
  follower.poll();
  const watched = w.openDirs();
  release();
  assert.deepEqual(w.openDirs(), []);

  follower.wakeOnChange();
  follower.poll();
  clock.advance(MIN_MS); // the early poll for the added watches
  assert.deepEqual(w.openDirs(), watched);
  a.append(notice(mailboxName(6)));
  w.open(seriesDir(dir, "a"))[0]!.onEvent();
  clock.advance(MIN_MS);
  assert.deepEqual(named(batches), [mailboxName(6)], "delivered with no poll by the caller");
});

// Mutation: `watcher.on("error", onError)` removed from `nodeWatchDir`: an error event on a real
// watcher with no listener throws (in a session, an uncaught exception that ends the process).
test("nodeWatchDir hands a real watcher's error to onError", (t) => {
  const dir = journalDir(t);
  mkdirSync(dir, { recursive: true });
  const errors: unknown[] = [];
  const watcher = nodeWatchDir(
    dir,
    () => undefined,
    (e) => errors.push(e),
  );
  t.after(() => watcher.close());
  const failure = errno("EACCES");
  (watcher as unknown as EventEmitter).emit("error", failure);
  assert.deepEqual(errors, [failure]);
});

// Mutation: `persistent: true` in `nodeWatchDir`: the child process never exits on its own.
test("nodeWatchDir does not keep a process alive", async (t) => {
  const dir = journalDir(t);
  mkdirSync(dir, { recursive: true });
  const url = pathToFileURL(join(import.meta.dirname, "journal-follower.ts")).href;
  const script = `import { nodeWatchDir } from ${JSON.stringify(url)}; nodeWatchDir(${JSON.stringify(dir)}, () => {}, () => {}); console.log("watching");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = once(child, "close");
  // Starting node is the slow part on a busy machine, so the guard on the exit begins only once the
  // watch is up. A child that fails before that closes its output, which ends this wait too.
  await Promise.race([once(child.stdout, "data"), closed]);
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, {
    what: "the watching process to exit by itself",
  });
  assert.deepEqual(await closed, [0, null], stderr);
});

// Mutation: the clamp in `#wake` removed (`Math.min(gap, ...)`): after the wall clock stepped back
// 10 s, the early poll would wait 10 s plus the spacing.
test("a wall clock that steps back delays an early poll by the spacing at most", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  t.after(() => a.close());
  const w = standIn();
  const fake = new FakeClock(1700000000000);
  let offset = 0;
  const clock: Clock = {
    now: () => fake.now() + offset,
    setTimeout: (fn, ms) => fake.setTimeout(fn, ms),
    setInterval: (fn, ms) => fake.setInterval(fn, ms),
    sleep: (ms, signal) => fake.sleep(ms, signal),
  };
  const follower = createJournalFollower({
    journalDir: dir,
    settings: () => settings,
    clock,
    watchDir: w.watchDir,
  });
  t.after(() => follower.close());
  follower.wakeOnChange();
  follower.poll();
  fake.advance(MIN_MS);
  offset = -10000;
  w.open(seriesDir(dir, "a"))[0]!.onEvent();
  assert.equal(fake.nextDue(), fake.now() + MIN_MS);
});
