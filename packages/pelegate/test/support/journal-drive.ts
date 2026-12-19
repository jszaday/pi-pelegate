// Runs one service test on both discovery paths (#320): the scan path (store watches and their
// fallback poll) and the journal path (the journal follower's batches, with the reconcile scan as
// the backstop, docs/design-mailbox-journal.md sections 5.4, 5.6 and 13). A test written with
// `bothPaths` builds its world with `drivenWorld` and its service with `journalOf(w)`; the body does
// not change between paths. Step 3 of #320 deletes the scan path, and `DISCOVERY_PATHS` with it.
//
// On the journal path the world's store announces every durable write through its change sink, as
// it does in production, and `AnnouncingFollower` stands in for the process's follower: each poll
// hands its subscribers one batch naming the mailboxes announced since the last poll, with the
// notice kinds the real follower reports; the first poll is the baseline and delivers nothing. A
// write made behind the store's back (a file written or removed by hand) is announced by nothing,
// as in production: only the reconcile scan finds it. The reconcile scheduler is the real one. The
// real follower over a real journal is covered by test/journal-owner-delivery.test.ts.

import { basename } from "node:path";
import test from "node:test";
import type {
  ChangedMailbox,
  JournalBatch,
  JournalFollower,
  JournalSubscriber,
} from "../../src/ports/journal-follower.ts";
import type { ReconcileScheduler } from "../../src/ports/journal-reconcile.ts";
import type { MailboxChange, MailboxChangeSink } from "../../src/ports/store.ts";
import { createReconcileScheduler } from "../../src/services/journal-reconcile.ts";
import { serviceWorld, type ServiceWorld, type ServiceWorldOptions } from "./service-harness.ts";

export type DiscoveryPath = "scan" | "journal";
export const DISCOVERY_PATHS: readonly DiscoveryPath[] = ["scan", "journal"];

type Hooks = { after(fn: () => unknown): void };

/** A follower whose notices are the store's own announcements, delivered at the next poll. */
export class AnnouncingFollower implements JournalFollower {
  #subscribers: JournalSubscriber[] = [];
  #pending: MailboxChange[] = [];
  #baselined = false;
  /** Open `wakeOnChange` holds. */
  holds = 0;
  /** While set, the store's announcements are lost (a test that names changes itself). */
  muted = false;
  /** The store's change sink: every announced write waits for the next poll. */
  readonly sink: MailboxChangeSink = {
    announce: (change) => {
      if (!this.muted) this.#pending.push(change);
    },
  };

  subscribe(subscriber: JournalSubscriber): () => void {
    this.#subscribers.push(subscriber);
    return () => {
      this.#subscribers = this.#subscribers.filter((s) => s !== subscriber);
    };
  }

  poll(): void {
    this.#deliver(this.#take());
  }

  /** Hands every subscriber, now, a batch naming these mailboxes (one `state` notice each). */
  deliver(mailboxes: readonly string[]): void {
    this.#deliver(mailboxes.map((mailbox) => ({ kind: "state", mailbox })));
  }

  #take(): MailboxChange[] {
    // The first poll is the baseline (section 7.1): it records where the journal ends, so what was
    // announced before it is never delivered; the subscriber's own first walk finds it. The journal
    // is a fresh one (no series to resume), so the scheduler asks for no baseline scan.
    if (!this.#baselined) {
      this.#baselined = true;
      this.#pending.length = 0;
    }
    return this.#pending.splice(0);
  }

  #deliver(changes: readonly MailboxChange[]): void {
    const changed = new Map<string, { kinds: string[] }>();
    for (const change of changes) {
      const name = basename(change.mailbox);
      const entry = changed.get(name) ?? { kinds: [] };
      entry.kinds.push(
        change.recordKind === undefined ? change.kind : `${change.kind}:${change.recordKind}`,
      );
      changed.set(name, entry);
    }
    const batch: JournalBatch = {
      at: 0,
      active: true,
      complete: true,
      changed: [...changed].map(([mailbox, { kinds }]): ChangedMailbox => ({
        mailbox,
        notices: kinds.length,
        kinds,
        gapsUs: [],
      })),
      reconcile: [],
      series: { found: 0, created: 0, tornCompleted: 0 },
    };
    for (const subscriber of this.#subscribers) subscriber(batch);
  }

  wakeOnChange(): () => void {
    this.holds += 1;
    return () => void (this.holds -= 1);
  }

  close(): void {}

  /** Subscribers now listening. */
  get subscribed(): number {
    return this.#subscribers.length;
  }
}

/** What a journal-path service takes, and the parts a test may look at. */
export interface JournalDrive {
  follower: AnnouncingFollower;
  reconcile: ReconcileScheduler;
}

const pathOfTest = new WeakMap<object, DiscoveryPath>();
const drives = new WeakMap<ServiceWorld, JournalDrive>();

/** Registers `name` once per discovery path, suffixed `[scan]` and `[journal]`. */
export function bothPaths(name: string, fn: (t: test.TestContext) => Promise<void> | void): void {
  for (const path of DISCOVERY_PATHS)
    test(`${name} [${path}]`, (t) => {
      pathOfTest.set(t, path);
      return fn(t);
    });
}

/** The discovery path of a test registered with `bothPaths`; `scan` for any other test. */
export const pathOf = (t: object): DiscoveryPath => pathOfTest.get(t) ?? "scan";

/**
 * A service world on the test's discovery path. On the journal path its store announces to an
 * `AnnouncingFollower` and a real reconcile scheduler runs on the world's clock; with `selfPoll`
 * the follower is also polled every `mailbox.watchFallbackPollMs`, as the owner watcher polls it in
 * production, for a service that only subscribes (the status tracker).
 */
export function drivenWorld(
  t: Hooks & object,
  options: ServiceWorldOptions & { selfPoll?: boolean } = {},
): ServiceWorld {
  const { selfPoll, ...worldOptions } = options;
  if (pathOf(t) === "scan") {
    const w = serviceWorld(worldOptions);
    t.after(w.cleanup);
    return w;
  }
  const follower = new AnnouncingFollower();
  const w = serviceWorld({ ...worldOptions, notices: follower.sink });
  t.after(w.cleanup);
  const reconcile = createReconcileScheduler({
    clock: w.clock,
    logger: w.logger,
    settings: w.settings,
    store: w.store,
    scopeId: w.identity.scopeId,
    follower,
  });
  void reconcile.start();
  w.clock.advance(0); // the start scan, skipped with no subscriber yet: one interval timer is left
  t.after(() => reconcile.stop());
  if (selfPoll) {
    follower.poll(); // the baseline, as the owner watcher's start polls first
    const poll = w.clock.setInterval(() => follower.poll(), w.settings.mailbox.watchFallbackPollMs);
    t.after(() => poll.cancel());
  }
  drives.set(w, { follower, reconcile });
  return w;
}

/** The journal a service built in `w` takes: present on the journal path only. */
export function journalOf(w: ServiceWorld): { journal: JournalDrive } | Record<string, never> {
  const drive = drives.get(w);
  return drive === undefined ? {} : { journal: drive };
}

/** The journal of `w`, on the journal path only. */
export const driveOf = (w: ServiceWorld): JournalDrive | undefined => drives.get(w);
