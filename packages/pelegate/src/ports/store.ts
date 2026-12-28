// Store ports: the durable mailbox, the evidence store and the pi session reader. Implemented in
// store/ with node:fs; services see only these interfaces. Every method that touches the disk may
// throw an Error whose message names the file, the cause and the action.

import type {
  AgentState,
  BootstrapRecord,
  KindName,
  RecordKindMap,
  StartupOutcome,
  StoredRecord,
} from "./records.ts";
import type { Unsubscribe } from "./runtime.ts";

/**
 * A mailbox directory's absolute path. Opaque to callers: obtain one from `MailboxStore.locate`
 * (owner) or the child contract's PELEGATE_MAILBOX (child). Peer inboxes use the same type.
 */
export type MailboxId = string;

/** A settle claim that another process holds. */
export interface SettleClaimHeld {
  /** The claim directory. */
  claim: string;
  /** The process it names, when the record could be read. */
  pid: number | undefined;
}

/** The side that consumes a record; selects the dedupe cursor. */
export type RecipientSide = "child" | "owner" | "peer";

/** Releases a claim. Idempotent. */
export type Release = () => void;

/**
 * What is known about the processes that claimed an owner session (#26): `dead` only when every one
 * of them left or is proven gone; `unproven` when one can be judged neither way (another host or
 * process namespace, an unreadable record); `unrecorded` when none claimed it (an older build).
 */
export type OwnerVerdict = "alive" | "dead" | "unproven" | "unrecorded";

/** A terminal and the id of the hc core it belongs to. */
export interface OwnerTerminal {
  terminalId: string;
  coreId: string;
}

/** What hc said just now: the core read, and which of the terminals asked about are not live on it. */
export interface GoneTerminals {
  coreId: string;
  gone: ReadonlySet<string>;
}

/** Which processes own which sessions, so that another session can tell a dead owner from one hc cannot see. */
export interface OwnerPresence {
  /**
   * Records that this process owns `sessionId`; a no-op after `leave`. `own` is this process's hc
   * terminal; once given it stays in every later record.
   */
  claim(sessionId: string, own?: OwnerTerminal): void;
  /** This process no longer owns what it claimed. */
  leave(): void;
  /** The terminals on core `coreId` that the records of `sessionId` name. */
  terminals(sessionId: string, coreId: string): string[];
  /** Without `hc`, a record of another host identifier is never proven gone. */
  judge(sessionId: string, hc?: GoneTerminals): OwnerVerdict;
  /**
   * Removes what no longer protects anything: of sessions not in `owning`, records of gone processes
   * and unproven ones not written since `olderThan`; old temporary files and empty directories.
   */
  prune(owning: ReadonlySet<string>, olderThan: number): void;
}

export interface MailboxEntry {
  mailbox: MailboxId;
  state: AgentState;
}

/** The name of a stored record, without its content (`MailboxStore.recordNames`). */
export interface RecordName<K extends KindName = KindName> {
  kind: K;
  /** Sequence number of its direction; the counter is per kind directory, not per mailbox. */
  seq: number;
  id: string;
  /**
   * Reads and validates this one record exactly as `list` does, from the file the listing found:
   * no second listing and no second path resolution. Throws as `list` does without `onInvalid`;
   * undefined when the file vanished since the listing.
   */
  read(): StoredRecord<K> | undefined;
}

/**
 * A record file `list` moved out of the way because it could not be read or validated. The file
 * is in `<mailbox>/rejected/`; it is never listed again.
 */
export interface RejectedRecord {
  kind: KindName;
  /** The record's file name (basename) as it was in its kind directory. */
  file: string;
  /** Sequence number parsed from the file name. */
  seq: number;
  /** Why it was rejected (unparseable, schema mismatch, over the size limit); for an over-limit record it also names the setting and the action. */
  cause: string;
  /** Absolute path the file was moved to, which differs from `<mailbox>/rejected/<file>` on a name clash. */
  quarantinedTo: string;
}

export interface MailboxIssue {
  mailbox: MailboxId;
  /** File the problem is in, when known. */
  file?: string;
  /** Cause and action, such as "state.json is not valid JSON; remove the mailbox with stop_agent". */
  message: string;
}

export interface MailboxGcReport {
  removed: MailboxId[];
  issues: MailboxIssue[];
}

/** What `MailboxStore.readState` and `MailboxStore.scan` accept. */
export interface StateReadOptions {
  /**
   * Serve the state from the store's cache of parsed state files (`mailbox.stateCacheMaxMs`)
   * instead of reading the file again. The cached state can be up to that long stale where `stat`
   * hides another host's write (NFS), so only a caller that displays the state and never decides or
   * writes on it opts in. Fresh (false) when omitted.
   */
  cached?: boolean;
}

/** What a store write did, named as the journal's notice kinds (journal/notice.ts); a string union here because ports hold types only. */
export type MailboxChangeKind =
  | "created"
  | "state"
  | "record"
  | "processed"
  | "deleted"
  | "removed"
  | "reset";

/**
 * One durable store write, reported after the write and after the store released its locks. Peer
 * inboxes are never reported.
 */
export interface MailboxChange {
  kind: MailboxChangeKind;
  mailbox: MailboxId;
  /** The kind directory of a `record` change (and of a `deleted` record). */
  recordKind?: string;
  seq?: number;
  /** The scope id when the store knows it, so the sink can stamp a digest of it on the notice. */
  scopeId?: string;
  /** `performance.now()` when the durable step finished, so the sink can measure its own gap. */
  durableAt?: number;
}

/**
 * Receives every announced store write (the change journal's notifier, #254). It must never
 * throw into the write: the store calls it after the durable step and wraps it in a catch anyway.
 */
export interface MailboxChangeSink {
  announce(change: MailboxChange): void;
}

/**
 * The durable file mailbox (design section 2.3). Kind-specific storage (directory, filename,
 * size limit) comes from the kind registry the store is constructed with, so adding a kind does
 * not change this interface.
 */
export interface MailboxStore {
  /** `<agentDir>/pelegate/mailboxes/sha256(scopeId\0label)[:32]`. Pure; creates nothing. */
  locate(scopeId: string, label: string): MailboxId;
  /**
   * The mailbox whose directory name (the 32-hex name `locate` produces, as a journal notice names
   * it) is `name`, or undefined when `name` is not such a name. Pure; creates nothing, and the
   * mailbox may not exist.
   */
  mailboxNamed(name: string): MailboxId | undefined;
  /** Peer inbox `<dataRoot>/peers/<sessionId>`. Pure; creates nothing. */
  peerInbox(sessionId: string): MailboxId;
  /**
   * Take the exclusive startup claim, creating the mailbox. Throws an Error with
   * `code === "MAILBOX_CLAIM_OCCUPIED"` when a live process holds it.
   */
  claim(mailbox: MailboxId): Release;
  /**
   * Take the claim under which one process settles a dead agent; says who holds it while a
   * process has the holder's pid (another user's too), and recovers a dead holder's. Where the
   * platform records no start time (not Linux), a reused pid counts as the holder. Separate from
   * the startup claim, so a child process that outlives its terminal does not put off the settle.
   * An absent mailbox is not created.
   */
  claimSettle(mailbox: MailboxId): Release | SettleClaimHeld;
  /** Remove every record and state file, keeping the directory and the claim. */
  reset(mailbox: MailboxId): void;
  /**
   * Remove the mailbox entirely. Missing is not an error.
   *
   * With `stillDead`, the store first takes the mailbox's sequence locks (the ones `append` and
   * `markProcessed` take), calls `stillDead()` under them and removes only when it returns true,
   * so a record appended after the caller's own check cannot be lost. Each lock is taken with one
   * non-waiting attempt: a held lock, or a writer queued for it, means a writer is active, so the
   * removal is vetoed too and the caller tries again on its next sweep. Returns false when
   * `stillDead` or a busy lock vetoed the removal and nothing was touched; true otherwise. This
   * stays synchronous because it never waits.
   */
  remove(mailbox: MailboxId, stillDead?: () => boolean): boolean;

  /** Whether the mailbox holds a file that only a Claude Code child writes; false when unreadable. */
  hasClaudeFiles(mailbox: MailboxId): boolean;

  writeBootstrap(mailbox: MailboxId, record: BootstrapRecord): void;
  readBootstrap(mailbox: MailboxId): BootstrapRecord | undefined;
  writeStartup(mailbox: MailboxId, outcome: StartupOutcome): void;
  readStartup(mailbox: MailboxId): StartupOutcome | undefined;
  writeState(mailbox: MailboxId, state: AgentState): void;
  readState(mailbox: MailboxId, options?: StateReadOptions): AgentState | undefined;

  /**
   * Validate `record` against its kind's schema and size limit, assign the next sequence number of
   * its direction, and write it atomically. Throws when invalid or too large, or with
   * `MailboxError` code `SEQ_LOCK_BUSY` when the sequence lock stays busy for `lock.assignmentWaitMs`.
   * A busy lock is waited for without blocking the event loop (other timers and I/O keep running),
   * in arrival order across processes; the write itself runs synchronously under the lock.
   *
   * An id already stored writes nothing and returns the stored record. So does a `result` for a
   * request that already has one, whatever its id: the check and the write are one step under the
   * lock, across processes, so a request gets one result (#479). A caller tells by the returned id.
   */
  append<K extends KindName>(
    mailbox: MailboxId,
    kind: K,
    record: RecordKindMap[K],
  ): Promise<StoredRecord<K>>;
  /**
   * Records of the given kinds in sequence order, optionally only those after `afterSeq`.
   *
   * Without `onInvalid`, an unreadable or invalid record file makes `list` throw. With it, such a
   * file (unparseable, failing its schema, or over its size limit) is moved by atomic rename into
   * `<mailbox>/rejected/` (a name clash gets a unique suffix), `onInvalid` is called with the
   * details, and listing continues with later records. The file is quarantined, never skipped in
   * place, so a later record is never delivered while an earlier one stays in the directory. An
   * over-limit record is quarantined permanently, also when it became too large only because a
   * size limit was lowered (it would otherwise block the mailbox forever); the report says to raise
   * the limit, move the file back from `rejected/` and restart pi (the watcher keeps its position in memory). If the rename itself fails, `onInvalid` is not called and `list` throws.
   *
   * Before the move, a note beside the new place records that the file is unreported; it stays until
   * `markRejectionReported`, so a caller that dies before its report is delivered can find the file
   * again with `unreportedRejections`. A note that cannot be written is logged and does not stop the
   * move; only that file's report can then be lost.
   */
  list<K extends KindName>(
    mailbox: MailboxId,
    kinds: readonly K[],
    options?: {
      afterSeq?: number;
      onInvalid?: (rejected: RejectedRecord) => void;
    },
  ): StoredRecord<K>[];
  /**
   * The quarantined files of a mailbox whose report was not confirmed, by file name. It lists
   * `rejected/`, so it is for a start, not for every poll. Files that a build without the note
   * quarantined are not returned. A note that cannot be read is passed to `onUnreadable` with its
   * path and left out; the others are returned. Throws when `rejected/` cannot be listed.
   */
  unreportedRejections(
    mailbox: MailboxId,
    onUnreadable: (note: string, error: unknown) => void,
  ): RejectedRecord[];
  /** Removes the note of a quarantined file (its `RejectedRecord.quarantinedTo`); no error if gone. */
  markRejectionReported(mailbox: MailboxId, quarantinedTo: string): void;
  /**
   * The names of the records `list` would return for `kinds`, in the same order, from one
   * directory listing per kind directory: no record file is opened, read or validated, so a
   * damaged or over-limit record is named here and only fails when `list` reads it. A caller that
   * keeps parsed records (the status tracker) diffs this against what it holds and reads only the
   * names it has not seen. A name never denotes two different records within one mailbox
   * incarnation (sequence numbers are never reused), but a removed and recreated mailbox restarts
   * at 1, so such a cache is keyed by the run as well.
   */
  recordNames<K extends KindName>(mailbox: MailboxId, kinds: readonly K[]): RecordName<K>[];
  read<K extends KindName>(mailbox: MailboxId, kind: K, id: string): StoredRecord<K> | undefined;
  /** Delete one record. Missing is not an error. */
  delete(mailbox: MailboxId, kind: KindName, id: string): void;

  /** Whether `side` already processed record `id` (at-least-once dedupe). */
  isProcessed(mailbox: MailboxId, side: RecipientSide, id: string): boolean;
  /**
   * The ids `side` has processed, read once. A pass over many records takes this snapshot at its
   * start and looks each record up in it, instead of re-reading the file per record with
   * `isProcessed`. It is a copy: a mark written after it is taken is not in it, so a caller that
   * must not act on a record twice holds its own delivery lock, or its own in-flight set, across
   * the pass. Throws exactly as `isProcessed` does when the file is damaged.
   */
  processedIds(mailbox: MailboxId, side: RecipientSide): ReadonlySet<string>;
  /**
   * Record that `side` processed `id`. Durable before the promise resolves. Waits for the
   * sequence lock like `append`, with the same `SEQ_LOCK_BUSY` failure.
   */
  markProcessed(mailbox: MailboxId, side: RecipientSide, id: string): Promise<void>;

  /**
   * Call `onChange` after any file in the mailbox changes, using fs.watch plus a backstop poll
   * (`mailbox.watchFallbackPollMs`, backing off to `mailbox.watchFallbackPollMaxMs` while idle).
   * Coalesces bursts.
   */
  watch(mailbox: MailboxId, onChange: () => void): Unsubscribe;

  /**
   * For each of `mailboxes`, a string that differs whenever anything in the mailbox changed: its
   * state, records and processed marks. Lists and stats files and reads none, so it is far cheaper
   * than reading the mailbox. Each id is checked as every managed operation checks it (directly
   * under the mailbox or peers root, `PATH_UNMANAGED` otherwise), but the check resolves each
   * distinct parent once per call, not once per id (#355). Never throws: an id that is refused, or
   * whose signature cannot be taken, is absent from the map, which is keyed by the ids as given.
   */
  contentSignatures(mailboxes: readonly MailboxId[]): ReadonlyMap<MailboxId, string>;

  /**
   * Every mailbox with a readable state, optionally only those of `scopeId`, plus problems found.
   * Lists the mailbox root afresh on every call, so a mailbox created where the root's timestamp
   * hides it (an NFS attribute cache) is found by the next scan: this is the journal's reconcile
   * scan (docs/design-mailbox-journal.md section 5.6, services/journal-reconcile.ts).
   */
  scan(
    scopeId?: string,
    options?: StateReadOptions,
  ): { entries: MailboxEntry[]; issues: MailboxIssue[] };
  /**
   * `scan` in steps: the generator yields, holding nothing, after every `batchSize` mailboxes so
   * the caller can give the event loop a turn, and returns what `scan` returns. For the retention
   * pass; the hot paths keep the one-pass `scan`.
   */
  scanBatches(
    batchSize: number,
    scopeId?: string,
  ): Generator<void, { entries: MailboxEntry[]; issues: MailboxIssue[] }, void>;
  /** Remove settled or exited mailboxes whose state is older than `olderThan` (epoch ms). Temp-file debris is `sweepTemporaryFiles`. */
  collect(olderThan: number): MailboxGcReport;
  /**
   * `collect` in steps: the generator yields, holding no claim or lock, before every removal (and
   * between the scan's steps of `batchSize` mailboxes) so the caller can give the event loop a
   * turn, and returns the report. It removes a mailbox by renaming it to a tombstone under its
   * claim and leaves the tombstone's files for `sweepTemporaryFiles` to delete; `collect` deletes
   * them inline.
   */
  collectBatches(olderThan: number, batchSize: number): Generator<void, MailboxGcReport, void>;
  /**
   * Delete crash debris (`.<name>.<uuid>.tmp` regular files last modified before `olderThan`) from
   * every mailbox and peer inbox, and the tombstones of mailboxes `collectBatches` removed (also
   * those a crashed pass left behind). Asynchronous and yielding: no synchronous whole-store walk. Never
   * follows a symlink. Returns the problems found; `signal` ends it between directories.
   */
  sweepTemporaryFiles(olderThan: number, signal?: AbortSignal): Promise<MailboxIssue[]>;
  /**
   * Run `sweep` unless another session sharing this data root swept less than `intervalMs` ago or
   * is sweeping now, so one session per root does the whole-store work per interval. A holder that is
   * gone (proved by pid and start time) loses its lease; a live one never does, and nothing is killed.
   * A sweep that throws or is aborted writes no record, so the next tick retries; one that returns,
   * whatever it reports, counts as done.
   */
  runExclusiveSweep<T>(intervalMs: number, sweep: () => Promise<T>): Promise<SweepLeaseOutcome<T>>;
}

/** The result of `runExclusiveSweep`: the sweep's value, or why this session did not run it. */
export type SweepLeaseOutcome<T> =
  | {
      ran: true;
      value: T;
      /** Set when the sweep finished but the lease could not be released: why (the sweep itself ran). */
      releaseFailure?: string;
    }
  | {
      ran: false;
      /** Names the other holder or the unverifiable lease. */
      reason: string;
      /** True when an operator should look (an unverifiable lease, a stuck live holder), false for the ordinary skip. */
      problem: boolean;
      /** Set when this session took the lease, found a recent sweep and skipped, but could not release the lease: why. */
      releaseFailure?: string;
    };

/** A stored evidence snapshot. */
export interface EvidenceItem {
  id: string;
  name: string;
  sha256: string;
  bytes: number;
  createdAt: number;
}

export interface EvidencePageRequest {
  /** 1-based first line. */
  offset?: number;
  /** Lines to return, capped by `evidence.readMaxLines`. */
  limit?: number;
  /** Byte position to continue from, as returned in `EvidencePage.nextByteOffset`. */
  byteOffset?: number;
}

export interface EvidencePage {
  item: EvidenceItem;
  text: string;
  /** 1-based first line returned. */
  firstLine: number;
  lineCount: number;
  /** Present when more remains; pass it back as `byteOffset`. */
  nextByteOffset?: number;
  truncated: boolean;
}

/**
 * Reads the references to evidence again. A cleanup that yields holds the sets it was given across
 * awaits, so it calls this once, just before its first removal, and spares what a record has named
 * since. Resolves undefined when a mailbox cannot be read, which means: remove nothing.
 */
export type EvidenceRecheck = () => Promise<
  { referenced: ReadonlySet<string>; protected: ReadonlySet<string> } | undefined
>;

/** Immutable snapshots of files handed between agents. */
export interface EvidenceStore {
  /** Copy a regular file (capped by `evidence.snapshotMaxBytes`) and hash it. */
  snapshotFile(path: string, signal?: AbortSignal): Promise<EvidenceItem>;
  /** Store text content under `name`. */
  putText(name: string, content: string): Promise<EvidenceItem>;
  get(id: string): Promise<EvidenceItem | undefined>;
  readPage(id: string, request: EvidencePageRequest, signal?: AbortSignal): Promise<EvidencePage>;
  /**
   * Remove snapshots created before `olderThan` (epoch ms) that no live mailbox references. Walks
   * with `node:fs/promises` (every call returns to the event loop); `signal` ends it between snapshots.
   */
  collect(
    olderThan: number,
    referenced: ReadonlySet<string>,
    signal?: AbortSignal,
    recheck?: EvidenceRecheck,
  ): Promise<{ removed: string[] }>;
  /**
   * Enforce a total size cap: while the snapshots on disk add up to more than `maxBytes`, remove
   * eligible snapshots, never one in `plan.protected`. Order: snapshots without a `plan.settledAt`
   * entry first (oldest `createdAt` first), then the others by ascending `settledAt` (`createdAt`
   * breaks ties). Also never an unreferenced snapshot (no `settledAt` entry) whose `createdAt` is at or
   * after `plan.keepNewerThan`, since its record may be about to be written. Returns the ids removed and the bytes left, which is above `maxBytes` when the
   * protected snapshots alone exceed it.
   */
  trim(
    maxBytes: number,
    plan: {
      protected: ReadonlySet<string>;
      settledAt: ReadonlyMap<string, number>;
      /** Epoch ms cutoff, see above. */
      keepNewerThan: number;
    },
    signal?: AbortSignal,
    recheck?: EvidenceRecheck,
  ): Promise<{ removed: string[]; bytes: number }>;
}

/** A persisted pi session file. */
export interface SessionFileInfo {
  path: string;
  sessionId: string;
  /** The cwd recorded in the session header; resume must launch there (design F6). */
  cwd: string;
  createdAt?: number;
  /** True when herdsman's context-retirement check would refuse to continue it. */
  retired: boolean;
}

export interface TranscriptEntry {
  role: "user" | "assistant" | "tool" | "custom";
  text: string;
  toolName?: string;
  at?: number;
}

export interface Transcript {
  session: SessionFileInfo;
  entries: TranscriptEntry[];
  /** True when `transcript.maxBytes` or `transcript.toolResultMaxBytes` cut content. */
  truncated: boolean;
}

/** Reads pi's persisted session JSONL. Never writes. */
export interface SessionReader {
  /** Find a session by exact path, or by UUID under the agent dir. */
  locate(
    ref: { path: string } | { sessionId: string },
    signal?: AbortSignal,
  ): Promise<SessionFileInfo | undefined>;
  read(path: string, signal?: AbortSignal): Promise<Transcript>;
}
