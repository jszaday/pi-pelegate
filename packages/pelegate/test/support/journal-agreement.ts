// Shared harness of the journal shadow agreement tests (#274): writer processes running this
// branch's store and notifier in shadow mode (journal-agreement-child.fixture.ts), and the owner's
// side, a ready journal with the real shadow reader and a walk of the mailbox root that reports what
// changed in each mailbox by class of change, as the owner watcher's own walk does (#289): the
// classes `contentChanges` finds between a mailbox's previous and new content signature, and `other`
// for a mailbox first seen after the baseline, which the walk cannot classify.
//
// Determinism: a test walks only while every writer is quiet (a round ends with the writers'
// replies, sent after their notices are flushed), so the counts do not depend on how writers
// interleave with each other or with the reader. The owner's clock is a FakeClock started at the
// wall clock (registry records carry the writers' wall-clock time); it stands still during a round
// and is advanced past the grace window to settle.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeJournalFs } from "../../src/journal/fs.ts";
import { migrate } from "../../src/journal/migration.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import type { ObservedChange, ShadowStats } from "../../src/ports/journal-shadow.ts";
import { createJournalShadow } from "../../src/store/journal-shadow.ts";
import { createMigrationLock } from "../../src/store/journal-lock.ts";
import { contentChanges, FileMailboxStore } from "../../src/store/mailbox.ts";
import { MAILBOX_DIR_PATTERN } from "../../src/store/paths.ts";
import { FakeClock } from "./fake-clock.ts";
import { settingsWith } from "./store-fixtures.ts";

const CHILD = new URL("./journal-agreement-child.fixture.ts", import.meta.url).pathname;
const OWNER_HOST = "host-a";
export const SCOPE = "scope-session";
export const settings = settingsWith({ journal: { mode: "shadow" } as never });
const grace = settings.journal.noticeGraceMs;

const roots: string[] = [];
const live = new Set<ChildProcess>();
/** Kills every writer still running and removes every data root; register it with `after`. */
export function cleanup(): void {
  for (const child of live) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export interface Op {
  op: "state" | "append" | "processed";
  label: string;
  n: number;
}
export type Reply = Record<string, unknown> & {
  stats?: { written: number; dropped: number };
};

export interface Writer {
  child: ChildProcess;
  send(command: Record<string, unknown>): Promise<Reply>;
  killed(): Promise<void>;
}

/** A writer process for `hostId`; every command gets one reply line. */
export function writer(
  dataRoot: string,
  hostId: string,
  limits: Record<string, number> = {},
): Writer {
  const child = spawn(
    process.execPath,
    [CHILD, JSON.stringify({ dataRoot, scopeId: SCOPE, ...limits })],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PELEGATE_HOST_ID: hostId },
    },
  );
  live.add(child);
  let buffered = "";
  let stderr = "";
  const waiting: ((line: string) => void)[] = [];
  const failed: ((error: Error) => void)[] = [];
  child.stderr!.on("data", (d: Buffer) => (stderr += String(d)));
  child.stdout!.on("data", (d: Buffer) => {
    buffered += String(d);
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      failed.shift();
      waiting.shift()?.(line);
    }
  });
  const exited = new Promise<void>((resolve) =>
    child.once("exit", (code) => {
      live.delete(child);
      for (const fail of failed.splice(0))
        fail(new Error(`writer exited (${code}) before replying: ${stderr}`));
      resolve();
    }),
  );
  return {
    child,
    send(command) {
      return new Promise<Reply>((resolve, reject) => {
        waiting.push((line) => resolve(JSON.parse(line) as Reply));
        failed.push(reject);
        child.stdin!.write(`${JSON.stringify(command)}\n`);
      });
    },
    async killed() {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

/** The owner's side: a data root with a ready journal, the shadow reader and a walk of the mailbox root. */
export function owner() {
  const dataRoot = mkdtempSync(join(tmpdir(), "pelegate-agreement-"));
  roots.push(dataRoot);
  const journalDir = join(dataRoot, "journal");
  // The owner's session created the journal before any child existed, as it does in a real tree.
  const migrated = migrate({
    journalDir,
    hostId: OWNER_HOST,
    runId: randomUUID(),
    lock: createMigrationLock({
      locksDir: join(dataRoot, "locks"),
      hostId: OWNER_HOST,
      ticketWaitMs: settings.lock.assignmentWaitMs,
    }),
    fs: nodeJournalFs,
  });
  assert.equal(migrated.status, "ready");
  // Registry records carry the writers' wall-clock time, so the owner's clock starts there too.
  const clock = new FakeClock(Date.now());
  const shadow = createJournalShadow({
    journalDir,
    locksDir: join(dataRoot, "locks"),
    hostId: OWNER_HOST,
    settings: () => settings,
    clock,
  });
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
  });
  // The baseline: the journal exists and has no series, so every series found later is news. It
  // stands for the owner watcher's first sync, made on an empty mailbox root.
  shadow.poll();
  // The kind directories in the order contentSignature lists them after the mailbox directory.
  const directories = [...new Set(KINDS.map((def) => def.storage.directory))];
  let seen = new Map<string, string>();
  /**
   * What changed in each mailbox since the last walk, as the owner watcher reports it to the shadow:
   * a mailbox found after the baseline is `other` (the watcher notes it so and only then attaches
   * its watch, so the writes that made it are not classified), and a known mailbox reports the
   * classes `contentChanges` finds between its previous and new signature, which its watch passes
   * to the watcher. A mailbox that disappears is not reported; no test removes one.
   */
  const walk = (): ObservedChange[] => {
    const root = join(dataRoot, "mailboxes");
    const now = new Map<string, string>();
    for (const name of existsSync(root) ? readdirSync(root) : [])
      if (MAILBOX_DIR_PATTERN.test(name)) now.set(name, store.contentSignature(join(root, name)));
    const changed: ObservedChange[] = [];
    for (const [mailbox, signature] of now) {
      const previous = seen.get(mailbox);
      const changes =
        previous === undefined
          ? (["other"] as const)
          : contentChanges(previous, signature, directories);
      if (changes.length > 0) changed.push({ mailbox, changes });
    }
    seen = now;
    return changed;
  };
  let observed = 0;
  /**
   * One walk compared with the journal; `noticesFirst` chooses which side reaches the shadow first.
   * `observed` counts units, one per class of change in a mailbox, as the shadow's counters do.
   */
  const compare = (noticesFirst: boolean): ObservedChange[] => {
    const changed = walk();
    observed += changed.reduce((sum, c) => sum + c.changes.length, 0);
    if (noticesFirst) shadow.poll();
    shadow.observe(changed);
    if (!noticesFirst) shadow.poll();
    return changed;
  };
  /** Ends every grace window, so every comparison is settled. */
  const settle = (): ShadowStats => {
    shadow.poll();
    clock.advance(grace * 3);
    shadow.poll();
    return shadow.stats();
  };
  return {
    dataRoot,
    clock,
    shadow,
    walk,
    compare,
    settle,
    observed: () => observed,
  };
}

export const state = (label: string, n: number): Op => ({ op: "state", label, n });
export const append = (label: string, n: number): Op => ({ op: "append", label, n });
export const processed = (label: string, n: number): Op => ({
  op: "processed",
  label,
  n,
});

/** Every walk change (one class of change in one mailbox) matched by a notice, and nothing else counted. */
export function assertAgreement(stats: ShadowStats, observed: number): void {
  const text = JSON.stringify(stats);
  assert.ok(observed > 0, "the walk saw changes");
  assert.equal(stats.matched, observed, `every walk change is matched: ${text}`);
  assert.equal(stats.unannounced, 0, text);
  assert.equal(stats.unattributed, 0, text);
  assert.equal(stats.noticeOnly, 0, text);
  assert.equal(stats.gaps, 0, text);
  assert.equal(stats.pending, 0, text);
}
