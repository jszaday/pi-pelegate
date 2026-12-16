// Shared world for the peer fault tests: the peer service over a real file store and the fake
// hc, with a clock whose reading can be skewed against the timers and the filesystem.

import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KINDS } from "../../../src/kinds/registry.ts";
import type { PeerMessageRecord } from "../../../src/ports/records.ts";
import type { Clock, TimerHandle } from "../../../src/ports/runtime.ts";
import type { Settings } from "../../../src/settings/schema.ts";
import { PeerServiceImpl, type PeerInboxCollector } from "../../../src/services/peers.ts";
import { FileMailboxStore } from "../../../src/store/mailbox.ts";
import { FilePeerInboxCollector } from "../../../src/store/peer-gc.ts";
import {
  ownerIdentity,
  RecordingNotifier,
  serviceWorld,
  type ServiceWorld,
} from "../../support/service-harness.ts";
import { settingsWith } from "../../support/store-fixtures.ts";

export const ALICE = "aaaaaaaa-0000-4000-8000-000000000001";
export const BOB = "bbbbbbbb-0000-4000-8000-000000000002";
export const CAROL = "cccccccc-0000-4000-8000-000000000003";

type After = { after(fn: () => unknown): void };

/** A Clock reading `inner.now() + skew`; timers still follow the inner clock. */
export class SkewClock implements Clock {
  skew = 0;
  readonly #inner: Clock;
  constructor(inner: Clock) {
    this.#inner = inner;
  }
  now(): number {
    return this.#inner.now() + this.skew;
  }
  setTimeout(fn: () => void, delayMs: number): TimerHandle {
    return this.#inner.setTimeout(fn, delayMs);
  }
  setInterval(fn: () => void, intervalMs: number): TimerHandle {
    return this.#inner.setInterval(fn, intervalMs);
  }
  sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
    return this.#inner.sleep(delayMs, signal);
  }
}

export interface Session {
  svc: PeerServiceImpl;
  notifier: RecordingNotifier;
  terminal?: string;
  id: string;
}

export interface PeerWorld {
  w: ServiceWorld;
  store: FileMailboxStore;
  collector: FilePeerInboxCollector;
  settings: Settings;
  /** The clock the services read: the world's fake clock plus `skew`. */
  clock: SkewClock;
  peersRoot: string;
  session(id: string, name: string): Promise<Session>;
  /** A fresh service for an existing session (as after /reload or a crash restart). */
  restart(of: Session, store?: FileMailboxStore, collector?: PeerInboxCollector): PeerServiceImpl;
  /** One watcher poll interval. */
  poll(): void;
  /** Like `poll`, and lets the asynchronous processed marks that follow a delivery land. */
  pollAsync(): Promise<void>;
  inbox(id: string): string;
}

export function peerWorld(t: After, patch?: Parameters<typeof settingsWith>[0]): PeerWorld {
  const settings = settingsWith(patch);
  // Real time as the start, so filesystem mtimes and the fake clock agree for the GC grace.
  const w = serviceWorld({ settings, startTime: Date.now() });
  const clock = new SkewClock(w.clock);
  const services: PeerServiceImpl[] = [];
  t.after(async () => {
    for (const svc of services) await svc.stop();
    w.cleanup();
  });
  const peersRoot = join(w.dir, "peers");
  const store = new FileMailboxStore({
    mailboxRoot: join(w.dir, "mailboxes"),
    peersRoot,
    locksDir: join(w.dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock: w.clock,
    logger: w.logger,
  });
  const collector = new FilePeerInboxCollector({
    peersRoot,
    dataRoot: w.dir,
    store,
    settings: () => settings,
  });
  const build = (
    id: string,
    name: string,
    terminal: string,
    notifier: RecordingNotifier,
    s = store,
    c: PeerInboxCollector = collector,
  ) => {
    const svc = new PeerServiceImpl({
      ...w.deps,
      clock,
      identity: ownerIdentity({
        sessionId: id,
        scopeId: id,
        cwd: `/work/${name}`,
        agentDir: w.dir,
        terminalId: terminal,
      }),
      hc: w.hc,
      store: s,
      notifier,
      collector: c,
      sessionName: () => name,
    });
    services.push(svc);
    return svc;
  };
  const names = new Map<string, string>();
  return {
    w,
    store,
    collector,
    settings,
    clock,
    peersRoot,
    inbox: (id) => join(peersRoot, id),
    async session(id, name) {
      const term = await w.hc.run({
        argv: ["pi"],
        cwd: `/work/${name}`,
        env: {},
        labels: {},
        outlive_parent: false,
        no_notify: true,
      });
      names.set(id, name);
      const notifier = new RecordingNotifier();
      return { svc: build(id, name, term.address, notifier), notifier, id, terminal: term.address };
    },
    restart(of, s, c) {
      return build(of.id, names.get(of.id)!, of.terminal!, of.notifier, s, c);
    },
    poll: () => w.clock.advance(settings.mailbox.watchFallbackPollMs),
    pollAsync: () => w.clock.advanceAsync(settings.mailbox.watchFallbackPollMs),
  };
}

export function peerRecord(n: number, from: string, to: string, createdAt = 1): PeerMessageRecord {
  return {
    version: 1,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    runId: from,
    ownerSessionId: from,
    scopeId: from,
    label: "sender",
    createdAt,
    kind: "peerMessage",
    fromSessionId: from,
    fromName: "sender",
    fromCwd: "/work/sender",
    toSessionId: to,
    text: `message ${n}`,
  };
}

/** The file of record `n` (built by `peerRecord`) in `inbox`, as the store names it. */
export function peerFile(inbox: string, seq: number, n: number): string {
  const id = peerRecord(n, "x", "y").id;
  return join(inbox, "inbox", `${String(seq).padStart(12, "0")}-peer-message-${id}.json`);
}

export function inboxNames(inbox: string): string[] {
  try {
    return readdirSync(join(inbox, "inbox"))
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
}

/** Sets mtime and atime of `path` to `ms` epoch milliseconds. */
export function setMtime(path: string, ms: number): void {
  utimesSync(path, ms / 1000, ms / 1000);
}

export function plant(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}
