// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: records are laid out by the kind registry (directory, prefix, size limits) with sequence-numbered filenames, schemas are typebox, and workspace/pane renames, supervisor state and herdsman's per-kind switch statements are dropped.

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  type FSWatcher,
  type Stats,
} from "node:fs";
import { lstat as lstatAsync, readdir as readdirAsync, rm as rmAsync } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { TSchema } from "typebox";
import { tolerant } from "./tolerant.ts";
import { Value } from "typebox/value";
import type { AnyKindDef } from "../kinds/contract.ts";
import { parseRecordFileName, recordFileName } from "../kinds/naming.ts";
import type {
  AgentState,
  BootstrapRecord,
  KindName,
  RecordKindMap,
  StartupOutcome,
  StoredRecord,
} from "../ports/records.ts";
import type { Clock, Logger, TimerHandle, Unsubscribe } from "../ports/runtime.ts";
import type {
  ContentChange,
  MailboxChange,
  MailboxChangeSink,
  MailboxEntry,
  MailboxGcReport,
  MailboxId,
  MailboxIssue,
  MailboxStore,
  RecipientSide,
  RecordName,
  RejectedRecord,
  Release,
  SweepLeaseOutcome,
  StateReadOptions,
  WatchAllOptions,
} from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import {
  fsyncDirectory,
  makeDirectoryDurable,
  PRIVATE_DIR_MODE,
  realpathAllowingMissing,
  stageFileDurably,
  sweepStaleTemporaryFilesAsync,
  writeFileAtomically,
} from "./fs-atomic.ts";
import {
  claimProcessLock,
  claimProcessLockFair,
  tryClaimProcessLockFair,
  ProcessLockOccupiedError,
  ProcessLockUnverifiableError,
} from "./lock.ts";
import { FileSweepLease } from "./sweep-lease.ts";
import {
  byteLength,
  isNotFound,
  MAILBOX_DIR_PATTERN,
  mailboxDirName,
  numericSetting,
} from "./paths.ts";
import {
  readScopeIndex,
  sweepScopeIndexTemporaries,
  writeScopeIndex,
  type ScopeIndexEntry,
} from "./scope-index.ts";
import {
  AgentStateSchema,
  BootstrapSchema,
  ProcessedSchema,
  StartupOutcomeSchema,
} from "./schemas.ts";

const STATE_FILE = "state.json";
const STARTUP_FILE = "startup.json";
const BOOTSTRAP_FILE = "bootstrap.json";
const CLAIM_FILE = ".starting";
/** A removed mailbox's directory is renamed to `<prefix><name>.<uuid>` until its files are deleted; no mailbox directory name starts with a dot. */
const TOMBSTONE_PREFIX = ".removed.";
/** Quarantine directory for record files `list` could not read; ignored by every listing and signature. */
const REJECTED_DIR = "rejected";
const SEQ_FILE = ".seq";
/**
 * The sequence lock of a record directory (a kind directory for `append`, the mailbox directory for
 * `markProcessed`): `<locksDir>/mailbox-seq-<sha256 of the directory>`. `locksDir` and `directory` are
 * the real paths the store keys on; its waiters queue in `lockQueuePath` of the result.
 */
export function mailboxSequenceLockPath(locksDir: string, directory: string): string {
  return join(locksDir, `mailbox-seq-${createHash("sha256").update(directory).digest("hex")}`);
}

const SEQUENCE_LOCK_OPTIONS = {
  name: "mailbox sequence lock",
  occupiedMessage: "Mailbox sequence lock is busy",
};
const processedFile = (side: RecipientSide) => `processed-${side}.json`;
/** Generous width of one JSON-quoted id plus its separator, bounding the processed-id file. */
const MODE_BITS = 0o777; // pelegate-protocol: the permission bits of a mode, not a tunable
const PROCESSED_ID_BYTES = 64; // pelegate-protocol: file-size bound per remembered id, not a tunable limit
const SIDES: readonly RecipientSide[] = ["child", "owner", "peer"];
/** A peer inbox is one directory named by session id; ids with separators are refused. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Whether `sessionId` can name a peer inbox (non-empty, no path characters). */
export const isSessionId = (sessionId: string): boolean => SESSION_ID.test(sessionId);

export type MailboxErrorCode =
  | "MAILBOX_CLAIM_OCCUPIED"
  | "UNKNOWN_KIND"
  | "RECORD_INVALID"
  | "RECORD_TOO_LARGE"
  | "FILE_CORRUPT"
  | "PATH_UNMANAGED"
  | "SEQ_LOCK_BUSY";

/** Every mailbox failure: the message names the cause and the action, `code` names the class. */
export class MailboxError extends Error {
  readonly code: MailboxErrorCode;
  /** The cause alone, without the action, when the error was built from both (see `unreadable`). */
  readonly reason?: string;
  /** The action alone; `message` is `<reason>; <action>`. */
  readonly action?: string;
  constructor(
    code: MailboxErrorCode,
    message: string,
    options?: { cause?: unknown; reason?: string; action?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    if (options?.reason !== undefined) this.reason = options.reason;
    if (options?.action !== undefined) this.action = options.action;
  }
}

/** A MailboxError whose message is `<reason>; <action>`, keeping both parts as fields. */
function unreadable(
  code: MailboxErrorCode,
  reason: string,
  action: string,
  cause?: unknown,
): MailboxError {
  return new MailboxError(code, `${reason}; ${action}`, {
    reason,
    action,
    ...(cause === undefined ? {} : { cause }),
  });
}

export interface FileMailboxStoreOptions {
  /** Directory holding one subdirectory per agent mailbox (`<agentDir>/pelegate/mailboxes`). */
  mailboxRoot: string;
  /** Directory holding one inbox per peer session (`<dataRoot>/peers`). */
  peersRoot: string;
  /** Directory for process locks, shared by every process using the same mailboxes. */
  locksDir: string;
  /** The kind registry; the store has no knowledge of any kind beyond these definitions. */
  kinds: readonly AnyKindDef[];
  /** Current settings; read on every operation so a refreshed snapshot takes effect. */
  settings: () => Settings;
  clock: Clock;
  logger?: Logger;
  /**
   * File holding the scope index, a cache of which scope each mailbox directory belongs to
   * (`<dataRoot>/mailbox-scope-index.json`). Absent: no index is read or written.
   */
  scopeIndexPath?: string;
  /**
   * Receives one change per durable write to a mailbox (never a peer inbox), after the write and
   * after the store released its sequence and removal locks (#254). Wrapped in a catch: a sink can
   * never fail a write.
   */
  notices?: MailboxChangeSink;
}

/**
 * The coarsest timestamp granularity of a file system the store runs on (FAT: 2 s). A root listing
 * is reused only if the root's mtime was older than this when it was listed, so any later change
 * carries a different mtime.
 */
const ROOT_MTIME_GRANULARITY_MS = 2000; // pelegate-protocol: coarsest supported file system timestamp granularity (FAT, 2 s)

/** Scope index problems already logged by this process, so one cause is reported once. */
const reportedIndexProblems = new Set<string>();

/** The file-backed MailboxStore. */
export class FileMailboxStore implements MailboxStore {
  readonly #o: FileMailboxStoreOptions;
  readonly #kinds = new Map<string, AnyKindDef>();
  readonly #directories: readonly string[];
  readonly #lease: FileSweepLease;
  /** The roots as real paths, resolved once: locks are keyed on them and containment compares them. */
  readonly #mailboxRoot: string;
  readonly #peersRoot: string;
  readonly #locksDir: string;
  /**
   * Sequence-lock paths with a same-process writer in line, each mapped to the promise that settles
   * when the newest of them is done. A writer waits on its predecessor's promise instead of the lock,
   * so same-process writers pass the lock on with no ticket and no poll sleep; only the head of the
   * line meets other processes. An entry is dropped once its writer finishes and nobody queued behind.
   */
  readonly #lockChains = new Map<string, Promise<void>>();
  /** Mailboxes already reported as kept for an unprocessed result, so a sweep does not repeat the notice. */
  readonly #kept = new Set<MailboxId>();
  /** Directories whose mode this instance has set or checked; see #ensureDirectory. */
  readonly #modeVerified = new Set<string>();
  /**
   * Scope of each mailbox directory whose state was read, by directory name. A directory's scope
   * never changes (its name is a hash of scope and label), so a scoped scan or watch skips another
   * scope's directories without opening them. Entries go when their directory disappears.
   */
  readonly #scopes = new Map<string, string>();
  /** The label of each directory in #scopes, kept so the scope index can verify what it writes. */
  readonly #labels = new Map<string, string>();
  /**
   * The filtered name list of the last root listing, with the root's mtime and inode and the clock
   * time of the listing. Reused by the watch poll while all three allow it (#listRoot).
   */
  #rootListing: { names: string[]; mtimeMs: number; ino: number; at: number } | undefined;
  /** Scopes learned since the scope index was last written. */
  #indexDirty = false;
  #indexWriteFailed = false;
  /** The index as the last relisting read it, for the save of the same pass to merge into. */
  #indexRead: ReturnType<typeof readScopeIndex> | undefined;
  /**
   * The parsed state.json of each mailbox read lately, by file path, with the stat it was read under
   * and the clock time of that read. Invalidation rule (#212): an entry serves a read only if (1)
   * the file's mtime, ctime, size and inode are all what the entry was read under (ctime moves on any write, including one that restores the mtime), (2) the mtime was more
   * than ROOT_MTIME_GRANULARITY_MS behind the clock when it was read (else it is never stored, so a
   * rewrite in the same tick with the same size cannot share the key; an atomic rename changes the
   * inode too), (3) the entry is younger than `mailbox.stateCacheMaxMs`, and (4) the size is
   * within the current limit. This process's own writes and removals drop the entry. On a local file
   * system (1) and (2) make a hit exact. Only reads that ask for it (`cached`) use the cache; the
   * display-only owner status scan and child presentation pulse do, and every reader that decides
   * or writes on what it reads stays fresh. Where stat can be served from an attribute cache while
   * open() revalidates (NFS), a write by another host that stat does not show is seen at the latest
   * when (3) expires, the same bound and the same trust as the root listing (#listRoot). As with
   * the listing, the host clock is compared with the file system's mtime, so a server clock behind
   * this host's can make a fresh mtime look old enough to trust; (1) still holds, and (3) bounds
   * the rest. Entries hold a private copy: every read returns a fresh clone, so no caller can
   * change what a later read sees.
   */
  readonly #stateCache = new Map<
    string,
    { mtimeMs: number; ctimeMs: number; size: number; ino: number; at: number; state: unknown }
  >();
  /** Mailboxes whose state.json could not be read, with its signature then: re-read only if it changes. */
  readonly #broken = new Map<string, { signature: string; error: unknown }>();

  constructor(options: FileMailboxStoreOptions) {
    this.#o = options;
    this.#mailboxRoot = realpathAllowingMissing(options.mailboxRoot);
    this.#peersRoot = realpathAllowingMissing(options.peersRoot);
    this.#locksDir = realpathAllowingMissing(options.locksDir);
    for (const def of options.kinds) {
      if (this.#kinds.has(def.name))
        throw new MailboxError(
          "UNKNOWN_KIND",
          `kind "${def.name}" is registered twice; remove the duplicate from the kind registry`,
        );
      this.#kinds.set(def.name, def);
    }
    const prefixes = new Map<string, string>();
    for (const def of options.kinds) {
      const owner = prefixes.get(def.storage.prefix);
      if (owner)
        throw new MailboxError(
          "UNKNOWN_KIND",
          `kinds "${owner}" and "${def.name}" share the filename prefix "${def.storage.prefix}"; give each kind a unique storage.prefix`,
        );
      prefixes.set(def.storage.prefix, def.name);
    }
    this.#directories = [...new Set(options.kinds.map((def) => def.storage.directory))];
    this.#lease = new FileSweepLease({
      locksDir: this.#locksDir,
      clock: options.clock,
      ...(options.logger ? { logger: options.logger } : {}),
    });
  }

  runExclusiveSweep<T>(intervalMs: number, sweep: () => Promise<T>): Promise<SweepLeaseOutcome<T>> {
    return this.#lease.run(intervalMs, sweep);
  }

  /** `clock.now() - mailbox.retentionMs`: the `olderThan` a periodic cleanup passes to `collect`. */
  retentionCutoff(): number {
    return this.#o.clock.now() - this.#o.settings().mailbox.retentionMs;
  }

  // -- addressing --------------------------------------------------------------------------

  locate(scopeId: string, label: string): MailboxId {
    return join(this.#mailboxRoot, mailboxDirName(scopeId, label));
  }

  mailboxNamed(name: string): MailboxId | undefined {
    return MAILBOX_DIR_PATTERN.test(name) ? join(this.#mailboxRoot, name) : undefined;
  }

  peerInbox(sessionId: string): MailboxId {
    if (!SESSION_ID.test(sessionId))
      throw new MailboxError(
        "PATH_UNMANAGED",
        `session id ${JSON.stringify(sessionId)} cannot name a peer inbox because it is empty or contains path characters; pass the pi session id`,
      );
    return join(this.#peersRoot, sessionId);
  }

  #assertManaged(mailbox: MailboxId): string {
    const path = resolve(mailbox);
    // The parent is compared by real path, so a symlinked spelling of a root is still managed
    // and every caller ends up keying locks on the same canonical directory string.
    const parent = realpathAllowingMissing(dirname(path));
    if (parent !== this.#mailboxRoot && parent !== this.#peersRoot)
      throw new MailboxError(
        "PATH_UNMANAGED",
        `${path} is not a directory directly under the mailbox root ${this.#mailboxRoot} or the peers root ${this.#peersRoot}; use a path from locate() or peerInbox()`,
      );
    return join(parent, basename(path));
  }

  /**
   * Creates a managed directory and persists its creation back to the parent of its root, so a
   * mailbox that was acknowledged survives a crash. Every managed path sits under one of the roots.
   */
  #ensureDirectory(path: string): boolean {
    const root = path.startsWith(`${this.#peersRoot}${sep}`) ? this.#peersRoot : this.#mailboxRoot;
    const created = makeDirectoryDurable(path, dirname(root), PRIVATE_DIR_MODE);
    if (created) this.#rootListing = undefined;
    // The mode is set when the directory is created (the umask may have narrowed it) and checked
    // once per store instance for one that already existed. A chmod on every write would be an
    // attribute change that inotify reports to the watch on the parent, waking every watcher of
    // the mailbox root for every state write of every session.
    if (!created && this.#modeVerified.has(path)) return created;
    if (created || (statSync(path).mode & MODE_BITS) !== PRIVATE_DIR_MODE)
      chmodSync(path, PRIVATE_DIR_MODE);
    this.#modeVerified.add(path);
    return created;
  }

  /** `#announce` for a caller that only has the mailbox id: skips even the path check without a sink. */
  #announceFor(mailbox: MailboxId, change: Omit<MailboxChange, "mailbox" | "durableAt">): void {
    if (!this.#o.notices) return;
    this.#announce(this.#assertManaged(mailbox), change, performance.now());
  }

  /**
   * Reports one durable change to the sink, if there is one. Peer inboxes are skipped (a peer may
   * be an older build, and each session polls its own inbox in every mode). `scopeId` falls back
   * to the scope this store learned for the mailbox. Never throws: a sink must not fail a write.
   */
  #announce(
    path: string,
    change: Omit<MailboxChange, "mailbox" | "durableAt">,
    durableAt: number,
  ): void {
    const sink = this.#o.notices;
    if (!sink || dirname(path) !== this.#mailboxRoot) return;
    const scopeId = change.scopeId ?? this.#scopes.get(basename(path));
    try {
      sink.announce({
        ...change,
        mailbox: path,
        ...(scopeId === undefined ? {} : { scopeId }),
        durableAt,
      });
    } catch (error) {
      this.#o.logger?.warn(
        `the change sink failed for ${path} (${error instanceof Error ? error.message : String(error)}); the write is intact, and the notice was not announced`,
      );
    }
  }

  /** Refuses a mailbox that is a symlink: removing through it would act on its target. */
  #assertNotLink(path: string): void {
    try {
      if (!lstatSync(path).isSymbolicLink()) return;
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    throw new MailboxError(
      "PATH_UNMANAGED",
      `${path} is a symbolic link, so removing it could delete files outside the mailbox root ${this.#mailboxRoot}; delete the link by hand after checking where it points`,
    );
  }

  // -- claim, reset, remove ------------------------------------------------------------------

  claim(mailbox: MailboxId): Release {
    const path = this.#assertManaged(mailbox);
    const created = this.#ensureDirectory(path);
    if (created) this.#announce(path, { kind: "created" }, performance.now());
    return this.#claimLock(path);
  }

  /** The startup claim of a mailbox directory that already exists. */
  #claimLock(path: string): Release {
    try {
      return claimProcessLock(join(path, CLAIM_FILE), {
        name: "mailbox startup claim",
        occupiedMessage: `Mailbox ${path} is claimed by a live process; wait for it to finish starting or stop that agent first`,
      });
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError)
        throw new MailboxError("MAILBOX_CLAIM_OCCUPIED", error.message, { cause: error });
      if (error instanceof ProcessLockUnverifiableError)
        throw new Error(
          `${error.message}: the claim directory ${join(path, CLAIM_FILE)} is unreadable or damaged; if no agent is starting in ${path}, delete ${join(path, CLAIM_FILE)} and retry`,
          { cause: error.cause ?? error },
        );
      throw error;
    }
  }

  reset(mailbox: MailboxId): void {
    const path = this.#assertManaged(mailbox);
    this.#ensureDirectory(path);
    this.#stateCache.delete(join(path, STATE_FILE));
    for (const name of [STATE_FILE, STARTUP_FILE, BOOTSTRAP_FILE, ...SIDES.map(processedFile)])
      unlinkIfPresent(join(path, name));
    for (const directory of this.#directories) {
      for (const name of listNames(join(path, directory)))
        if (parseRecordFileName(name)) unlinkIfPresent(join(path, directory, name));
    }
    // A fresh start: the rejected records were already reported when they were quarantined.
    rmSync(join(path, REJECTED_DIR), { recursive: true, force: true });
    this.#announce(path, { kind: "reset" }, performance.now());
  }

  /**
   * Deletes the mailbox directory. The deletes themselves are not synced: after an
   * operating-system crash the worst outcome is a directory the next sweep removes again.
   * `state.json` goes first, so a directory that lost only part of its files has no state and no
   * reader treats it as a live mailbox. The sequence locks taken for `stillDead` are the same
   * durable locks `append` and `markProcessed` take on those paths, so they stay durable. Each is
   * tried once without waiting: a busy lock or a queued writer means a writer is active, so the
   * removal is vetoed (false, nothing touched) and the next sweep retries. That keeps this
   * method synchronous, since it never waits.
   */
  remove(mailbox: MailboxId, stillDead?: () => boolean): boolean {
    const path = this.#assertManaged(mailbox);
    this.#assertNotLink(path);
    if (!stillDead) {
      this.#removeFiles(path);
      this.#announce(path, { kind: "removed" }, performance.now());
      return true;
    }
    // The locks `append` (a kind directory) and `markProcessed` (the mailbox) take, in a fixed
    // order, so the check and the delete are atomic against every writer. A lock that is busy
    // vetoes the removal: everything taken so far is released and nothing is touched.
    const locked = [path, ...this.#directories.map((directory) => join(path, directory))];
    const releases: (() => void)[] = [];
    let durableAt: number | undefined;
    try {
      for (const directory of locked) {
        const release = this.#tryClaimSequenceLock(directory);
        if (!release) return false;
        releases.push(release);
      }
      if (!stillDead()) return false;
      this.#removeFiles(path);
      durableAt = performance.now();
    } finally {
      for (const release of releases.reverse()) release();
    }
    // After the locks are released, so a notice never lengthens their hold.
    this.#announce(path, { kind: "removed" }, durableAt);
    return true;
  }

  #removeFiles(path: string): void {
    // TODO(#37): assertNotLink runs before the state.json unlink, so a swap to a symlink in between can unlink one file at the link target; accepted because mailbox dirs are private 0700.
    // state.json goes first: its absence is the logical removal, the rest is cleanup.
    unlinkIfPresent(join(path, STATE_FILE));
    this.#stateCache.delete(join(path, STATE_FILE));
    rmSync(path, { recursive: true, force: true });
    this.#modeVerified.delete(path);
    this.#rootListing = undefined;
  }

  // -- bootstrap, startup, state -------------------------------------------------------------

  writeBootstrap(mailbox: MailboxId, record: BootstrapRecord): void {
    this.#writeJson(
      mailbox,
      BOOTSTRAP_FILE,
      BootstrapSchema,
      record,
      this.#o.settings().mailbox.bootstrapLimitBytes,
      "mailbox.bootstrapLimitBytes",
    );
    this.#announceFor(mailbox, { kind: "state" });
  }
  readBootstrap(mailbox: MailboxId): BootstrapRecord | undefined {
    return this.#readJson(
      mailbox,
      BOOTSTRAP_FILE,
      BootstrapSchema,
      this.#o.settings().mailbox.bootstrapLimitBytes,
    ) as BootstrapRecord | undefined;
  }
  writeStartup(mailbox: MailboxId, outcome: StartupOutcome): void {
    this.#writeJson(
      mailbox,
      STARTUP_FILE,
      StartupOutcomeSchema,
      outcome,
      this.#o.settings().mailbox.startupLimitBytes,
      "mailbox.startupLimitBytes",
    );
    this.#announceFor(mailbox, { kind: "state" });
  }
  readStartup(mailbox: MailboxId): StartupOutcome | undefined {
    return this.#readJson(
      mailbox,
      STARTUP_FILE,
      StartupOutcomeSchema,
      this.#o.settings().mailbox.startupLimitBytes,
    ) as StartupOutcome | undefined;
  }
  writeState(mailbox: MailboxId, state: AgentState): void {
    // Strict on what this build writes, but a newer build's fields already on disk are carried
    // over, so an older build's read-modify-write does not silently drop them (#101).
    this.#writeJson(
      mailbox,
      STATE_FILE,
      AgentStateSchema,
      state,
      this.#o.settings().mailbox.stateLimitBytes,
      "mailbox.stateLimitBytes",
      this.#unknownStateFields(mailbox),
    );
    const durableAt = performance.now();
    const managed = this.#assertManaged(mailbox);
    const name = basename(managed);
    if (MAILBOX_DIR_PATTERN.test(name)) {
      this.#remember(name, state.scopeId, state.label);
      this.#broken.delete(name);
    }
    this.#stateCache.delete(join(managed, STATE_FILE));
    this.#announce(managed, { kind: "state", scopeId: state.scopeId }, durableAt);
  }
  readState(mailbox: MailboxId, options: StateReadOptions = {}): AgentState | undefined {
    const file = join(this.#assertManaged(mailbox), STATE_FILE);
    const { mailbox: settings } = this.#o.settings();
    const limit = settings.stateLimitBytes;
    // Fresh by default: a caller that decides or writes on what it reads must see the file
    // (open() revalidates on NFS), never a cached parse. It neither reads nor fills the cache.
    if (!options.cached)
      return readValidated(file, AgentStateSchema, limit) as AgentState | undefined;
    const now = this.#o.clock.now();
    let info: Stats;
    try {
      info = statSync(file);
    } catch (error) {
      this.#stateCache.delete(file);
      if (isNotFound(error)) return undefined;
      throw error;
    }
    const cached = this.#stateCache.get(file);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.ctimeMs === info.ctimeMs &&
      cached.size === info.size &&
      cached.ino === info.ino &&
      info.size <= limit &&
      now - cached.at >= 0 &&
      now - cached.at < settings.stateCacheMaxMs
    )
      return structuredClone(cached.state) as AgentState;
    let state: unknown;
    try {
      state = readValidated(file, AgentStateSchema, limit, info);
    } catch (error) {
      this.#stateCache.delete(file);
      throw error;
    }
    if (
      state !== undefined &&
      settings.stateCacheMaxMs > 0 &&
      now - info.mtimeMs > ROOT_MTIME_GRANULARITY_MS
    )
      this.#stateCache.set(file, {
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        size: info.size,
        ino: info.ino,
        at: now,
        state: structuredClone(state),
      });
    else this.#stateCache.delete(file);
    return state as AgentState | undefined;
  }

  #writeJson(
    mailbox: MailboxId,
    name: string,
    schema: TSchema,
    value: unknown,
    limit: number,
    limitKey: string,
    carried: Record<string, unknown> = {},
  ): void {
    const path = this.#assertManaged(mailbox);
    const file = join(path, name);
    assertValid(schema, value, file);
    let text = JSON.stringify(value);
    if (Object.keys(carried).length > 0 && byteLength(text) <= limit) {
      const merged = JSON.stringify({ ...carried, ...(value as object) });
      if (byteLength(merged) <= limit) text = merged;
      else
        this.#o.logger?.warn(
          `${file}: unknown fields from a newer pelegate build were dropped to stay within the ${limitKey} limit of ${limit}`,
          { file, dropped: Object.keys(carried) },
        );
    }
    if (byteLength(text) > limit)
      throw new MailboxError(
        "RECORD_TOO_LARGE",
        `${file} would be ${byteLength(text)} bytes, over the ${limitKey} limit of ${limit}; shrink the content or raise ${limitKey}`,
      );
    this.#ensureDirectory(path);
    writeFileAtomically(file, text);
  }

  /** Top-level fields of the on-disk state.json this build does not know; {} if absent or unreadable. */
  #unknownStateFields(mailbox: MailboxId): Record<string, unknown> {
    try {
      const text = readFileSync(join(this.#assertManaged(mailbox), STATE_FILE), "utf8");
      const disk = JSON.parse(text) as unknown;
      if (disk === null || typeof disk !== "object" || Array.isArray(disk)) return {};
      const known = AgentStateSchema.properties as Record<string, unknown>;
      return Object.fromEntries(Object.entries(disk).filter(([key]) => !Object.hasOwn(known, key)));
    } catch {
      return {};
    }
  }

  #readJson(mailbox: MailboxId, name: string, schema: TSchema, limit: number): unknown | undefined {
    const file = join(this.#assertManaged(mailbox), name);
    // Hands back only the fields this build knows, so a caller that passes the result back into a
    // strict writer (state rewrite, resume's rollback of bootstrap and startup) is accepted;
    // writeState re-attaches the top-level extras of state.json from disk.
    return readValidated(file, schema, limit);
  }

  // -- records -------------------------------------------------------------------------------

  async append<K extends KindName>(
    mailbox: MailboxId,
    kind: K,
    record: RecordKindMap[K],
  ): Promise<StoredRecord<K>> {
    const path = this.#assertManaged(mailbox);
    const def = this.#def(kind);
    const settings = this.#o.settings();
    const where = `${kind} record ${JSON.stringify((record as { id?: unknown }).id)}`;
    assertValid(def.schema, record, where);
    const text = JSON.stringify(record);
    const size = byteLength(text);
    const sizeLimit = numericSetting(settings, def.storage.sizeLimitKey);
    if (size > sizeLimit)
      throw new MailboxError(
        "RECORD_TOO_LARGE",
        `${where} is ${size} bytes, over the ${def.storage.sizeLimitKey} limit of ${sizeLimit}; shorten the message or move content into an attachment, or raise ${def.storage.sizeLimitKey}`,
      );
    if (def.storage.bodyLimitKey) {
      const bodyLimit = numericSetting(settings, def.storage.bodyLimitKey);
      const fields = record as { text?: unknown; question?: unknown };
      const body =
        typeof fields.text === "string"
          ? fields.text
          : typeof fields.question === "string"
            ? fields.question
            : "";
      if (byteLength(body) > bodyLimit)
        throw new MailboxError(
          "RECORD_TOO_LARGE",
          `${where} has a ${byteLength(body)}-byte message body, over the ${def.storage.bodyLimitKey} limit of ${bodyLimit}; shorten the message or move content into an attachment, or raise ${def.storage.bodyLimitKey}`,
        );
    }
    const directory = join(path, def.storage.directory);
    this.#ensureDirectory(directory);
    const id = (record as { id: string }).id;
    // The record is written and fsynced under a temp name before the lock is taken, so its content
    // fsync is not part of the lock's hold time. Readers ignore the temp (parseRecordFileName only
    // accepts `<seq>-<prefix>-<id>.json`); it is renamed into place, or unlinked, below.
    const staged = stageFileDurably(directory, `${def.storage.prefix}-${id}.json`, text);
    // Set only when this call wrote the record (a repeated id returns the stored one and writes nothing).
    let written: { seq: number; durableAt: number } | undefined;
    try {
      const stored = await this.#withSequenceLock(directory, () => {
        let highest = this.#readCounter(directory);
        for (const name of listNames(directory)) {
          const parsed = parseRecordFileName(name);
          if (!parsed) continue;
          // Re-appending the same id (a retry after a crash) returns the stored record, not the retry's.
          if (parsed.prefix === def.storage.prefix && parsed.id === id)
            return {
              seq: parsed.seq,
              record:
                (this.#readRecord(join(directory, name), def) as typeof record | undefined) ??
                record,
            };
          highest = Math.max(highest, parsed.seq);
        }
        const seq = highest + 1;
        const name = recordFileName(def.storage.prefix, seq, id);
        // Three fsyncs under the lock, in this order (docs/design.md, "Append and its crashes"):
        // 1. the counter, durable (content, rename, directory) before the record can exist, so a crash
        //    skips a number and never reuses one: a reused number could sit below a watcher's cursor
        //    and be skipped for good;
        // 2. the record becomes visible by rename of the already durable temp, then
        // 3. the directory is synced before the lock is released, so the next writer's record (N+1)
        //    can never be durable while this one (N) is not: a reader, or an incremental listing
        //    that remembers the highest number it saw, never misses N behind N+1.
        writeFileAtomically(join(directory, SEQ_FILE), String(seq));
        renameSync(staged, join(directory, name));
        fsyncDirectory(directory);
        written = { seq, durableAt: performance.now() };
        return { seq, record };
      });
      // The lock is released: the notice does not lengthen its hold.
      if (written)
        this.#announce(
          path,
          { kind: "record", recordKind: def.storage.directory, seq: written.seq },
          written.durableAt,
        );
      return stored;
    } finally {
      // Gone after the rename; still there when this was a duplicate id or a step failed.
      unlinkIfPresent(staged);
    }
  }

  list<K extends KindName>(
    mailbox: MailboxId,
    kinds: readonly K[],
    options: {
      afterSeq?: number;
      onInvalid?: (rejected: RejectedRecord) => void;
    } = {},
  ): StoredRecord<K>[] {
    const path = this.#assertManaged(mailbox);
    const wanted = new Map<string, AnyKindDef>();
    for (const kind of kinds) {
      const def = this.#def(kind);
      wanted.set(def.storage.prefix, def);
    }
    const found = this.#recordFiles(path, wanted, options.afterSeq ?? 0);
    const out: StoredRecord<K>[] = [];
    for (const { seq, file, def } of found) {
      let record: RecordKindMap[KindName] | undefined;
      try {
        record = this.#readRecord(file, def);
      } catch (error) {
        if (!options.onInvalid || !(error instanceof MailboxError) || !isRejectable(error))
          throw error;
        const quarantinedTo = this.#quarantine(path, file);
        if (quarantinedTo === undefined) continue; // already gone: another reader moved or removed it
        options.onInvalid({
          kind: def.name as KindName,
          file: basename(file),
          seq,
          cause: rejectionCause(error, def),
          quarantinedTo,
        });
        continue;
      }
      if (record) out.push({ seq, record } as StoredRecord<K>);
    }
    return out;
  }

  recordNames<K extends KindName>(mailbox: MailboxId, kinds: readonly K[]): RecordName<K>[] {
    const path = this.#assertManaged(mailbox);
    const wanted = new Map<string, AnyKindDef>();
    for (const kind of kinds) {
      const def = this.#def(kind);
      wanted.set(def.storage.prefix, def);
    }
    return this.#recordFiles(path, wanted, 0).map(({ seq, file, def }) => {
      const read = (): StoredRecord<K> | undefined => {
        const record = this.#readRecord(file, def);
        return record ? ({ seq, record } as StoredRecord<K>) : undefined;
      };
      return {
        kind: def.name,
        seq,
        id: parseRecordFileName(basename(file))!.id,
        read,
      } as RecordName<K>;
    });
  }

  /** The record files of the wanted kinds above `afterSeq`, by sequence number, from listings only. */
  #recordFiles(
    path: string,
    wanted: ReadonlyMap<string, AnyKindDef>,
    afterSeq: number,
  ): { seq: number; file: string; def: AnyKindDef }[] {
    const found: { seq: number; file: string; def: AnyKindDef }[] = [];
    for (const directory of new Set([...wanted.values()].map((def) => def.storage.directory)))
      for (const name of listNames(join(path, directory))) {
        const parsed = parseRecordFileName(name);
        const def = parsed && wanted.get(parsed.prefix);
        if (parsed && def && def.storage.directory === directory && parsed.seq > afterSeq)
          found.push({ seq: parsed.seq, file: join(path, directory, name), def });
      }
    found.sort((a, b) => a.seq - b.seq || a.file.localeCompare(b.file));
    return found;
  }

  /** Moves a record file into `<mailbox>/rejected/` by rename; undefined when it vanished meanwhile. */
  #quarantine(mailboxPath: string, file: string): string | undefined {
    const directory = join(mailboxPath, REJECTED_DIR);
    let target = join(directory, basename(file));
    try {
      this.#ensureDirectory(directory);
      if (existsSync(target)) target = `${target}.${randomUUID()}`;
      renameSync(file, target);
      const parsed = parseRecordFileName(basename(file));
      this.#announce(
        mailboxPath,
        {
          kind: "deleted",
          recordKind: basename(dirname(file)),
          ...(parsed ? { seq: parsed.seq } : {}),
        },
        performance.now(),
      );
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw new MailboxError(
        "FILE_CORRUPT",
        `${file} is unreadable and could not be moved to ${directory} (${(error as Error).message}); fix the permissions of both directories or delete the file by hand`,
        { cause: error },
      );
    }
    return target;
  }

  read<K extends KindName>(mailbox: MailboxId, kind: K, id: string): StoredRecord<K> | undefined {
    const located = this.#find(mailbox, kind, id);
    if (!located) return undefined;
    const record = this.#readRecord(located.file, located.def);
    return record ? ({ seq: located.seq, record } as StoredRecord<K>) : undefined;
  }

  delete(mailbox: MailboxId, kind: KindName, id: string): void {
    const located = this.#find(mailbox, kind, id);
    if (!located) return;
    unlinkIfPresent(located.file);
    this.#announceFor(mailbox, {
      kind: "deleted",
      recordKind: basename(dirname(located.file)),
      seq: located.seq,
    });
  }

  #find(mailbox: MailboxId, kind: KindName, id: string) {
    const path = this.#assertManaged(mailbox);
    const def = this.#def(kind);
    const directory = join(path, def.storage.directory);
    for (const name of listNames(directory)) {
      const parsed = parseRecordFileName(name);
      if (parsed && parsed.prefix === def.storage.prefix && parsed.id === id)
        return { seq: parsed.seq, file: join(directory, name), def };
    }
    return undefined;
  }

  #readRecord(file: string, def: AnyKindDef): RecordKindMap[KindName] | undefined {
    const limit = numericSetting(this.#o.settings(), def.storage.sizeLimitKey);
    return readValidated(file, def.schema, limit) as RecordKindMap[KindName] | undefined;
  }

  #def(kind: KindName): AnyKindDef {
    const def = this.#kinds.get(kind);
    if (!def)
      throw new MailboxError(
        "UNKNOWN_KIND",
        `kind ${JSON.stringify(kind)} is not in the kind registry (${[...this.#kinds.keys()].join(", ")}); add its definition to src/kinds/registry.ts`,
      );
    return def;
  }

  #readCounter(directory: string): number {
    try {
      const value = Number(readFileSync(join(directory, SEQ_FILE), "utf8").trim());
      return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }
  }

  #sequenceLockPath(directory: string): string {
    return mailboxSequenceLockPath(this.#locksDir, directory);
  }

  /** One non-waiting claim of the sequence lock; undefined when a writer holds or awaits it. */
  #tryClaimSequenceLock(directory: string): (() => void) | undefined {
    const lockPath = this.#sequenceLockPath(directory);
    if (this.#lockChains.has(lockPath)) return undefined; // a writer of this process is in line
    return tryClaimProcessLockFair(
      lockPath,
      SEQUENCE_LOCK_OPTIONS,
      this.#o.settings().lock.assignmentWaitMs,
    );
  }

  /**
   * Sequence allocation is serialized across processes by a lock directory in `locksDir`. Only the
   * wait is asynchronous: `fn` runs synchronously in the tick that the claim resolves in (nothing
   * is awaited while the lock is held), so hold time does not include event-loop latency.
   */
  async #withSequenceLock<T>(directory: string, fn: () => T): Promise<T> {
    const lockPath = this.#sequenceLockPath(directory);
    const { assignmentWaitMs, assignmentPollMs, queueHeadPollMs } = this.#o.settings().lock;
    const deadline = performance.now() + assignmentWaitMs;
    // Same-process writers queue here, in call order, on a promise: no timer, no ticket, no file
    // access. The chain only ever resolves (never rejects), so a failed writer does not fail the next.
    const ahead = this.#lockChains.get(lockPath);
    let leave!: () => void;
    const turn = new Promise<void>((resolve) => (leave = resolve));
    this.#lockChains.set(lockPath, turn);
    let release: () => void;
    try {
      if (ahead) await ahead;
      // The wait bound covers the line in this process too, so a stuck holder fails every queued
      // writer at about assignmentWaitMs, not one after another.
      release = await claimProcessLockFair(lockPath, SEQUENCE_LOCK_OPTIONS, {
        waitMs: Math.max(0, deadline - performance.now()),
        pollMs: assignmentPollMs,
        headPollMs: queueHeadPollMs,
      });
    } catch (error) {
      leave();
      if (this.#lockChains.get(lockPath) === turn) this.#lockChains.delete(lockPath);
      if (!(error instanceof ProcessLockOccupiedError)) throw error;
      throw new MailboxError(
        "SEQ_LOCK_BUSY",
        `could not take the sequence lock ${lockPath} within lock.assignmentWaitMs (${assignmentWaitMs} ms); another process is writing this mailbox, retry, or raise lock.assignmentWaitMs`,
        { cause: error },
      );
    }
    try {
      return fn();
    } finally {
      try {
        release();
      } finally {
        leave();
        if (this.#lockChains.get(lockPath) === turn) this.#lockChains.delete(lockPath);
      }
    }
  }

  // -- dedupe --------------------------------------------------------------------------------

  isProcessed(mailbox: MailboxId, side: RecipientSide, id: string): boolean {
    return this.#readProcessed(mailbox, side).includes(id);
  }

  processedIds(mailbox: MailboxId, side: RecipientSide): ReadonlySet<string> {
    return new Set(this.#readProcessed(mailbox, side));
  }

  async markProcessed(mailbox: MailboxId, side: RecipientSide, id: string): Promise<void> {
    const path = this.#assertManaged(mailbox);
    this.#ensureDirectory(path);
    let durableAt: number | undefined;
    await this.#withSequenceLock(path, () => {
      const ids = this.#readProcessed(mailbox, side);
      if (ids.includes(id)) return;
      ids.push(id);
      const limit = this.#o.settings().mailbox.processedIdLimit;
      writeFileAtomically(
        join(path, processedFile(side)),
        JSON.stringify({ version: 1, ids: ids.slice(-limit) }),
      );
      durableAt = performance.now();
    });
    // The lock is released: the notice does not lengthen its hold.
    if (durableAt !== undefined) this.#announce(path, { kind: "processed" }, durableAt);
  }

  #readProcessed(mailbox: MailboxId, side: RecipientSide): string[] {
    const file = join(this.#assertManaged(mailbox), processedFile(side));
    const limit = this.#o.settings().mailbox.processedIdLimit;
    const value = readValidated(file, ProcessedSchema, (limit + 1) * PROCESSED_ID_BYTES) as
      | { ids: string[] }
      | undefined;
    return value ? [...value.ids] : [];
  }

  // -- watching ------------------------------------------------------------------------------

  watch(
    mailbox: MailboxId,
    onChange: (changes: () => readonly ContentChange[]) => void,
  ): Unsubscribe {
    const path = this.#assertManaged(mailbox);
    const directories = this.#directories;
    const dirs = [path, ...directories.map((d) => join(path, d))];
    return this.#observe(
      () => dirs,
      () => dirs.map((dir) => directorySignature(dir)).join("|"),
      // The diff is pure string work on the two reads already made, and runs only if asked for.
      (previous, next) => onChange(() => contentChanges(previous, next, directories)),
    );
  }

  contentSignature(mailbox: MailboxId): string {
    const path = this.#assertManaged(mailbox);
    return [path, ...this.#directories.map((d) => join(path, d))]
      .map((dir) => directorySignature(dir))
      .join("|");
  }

  watchAll(onChange: () => void, options: WatchAllOptions = {}): Unsubscribe {
    const root = this.#mailboxRoot;
    const { scopeId, content = false } = options;
    // The root reports a mailbox created or removed. A state write does not reach it (the
    // directory's mode is no longer re-set on every write), so each mailbox in scope gets watches
    // of its own, attached as it is discovered.
    return this.#observe(
      () => [
        root,
        ...this.#watchedNames(scopeId).flatMap((name) => {
          const path = join(root, name);
          return content ? [path, ...this.#directories.map((d) => join(path, d))] : [path];
        }),
      ],
      () => this.#scopedSignature(scopeId, content),
      onChange,
      { skipUnchanged: true },
    );
  }

  /**
   * The mailbox directories `watchAll` keeps a watch on: those of `scopeId` (all when undefined)
   * and those whose scope is not known yet (claimed but no state written, or unreadable). A
   * directory in the second group is watched so that the state written into it later is seen by
   * an event; once its scope is learned as another one, it drops out here.
   */
  #watchedNames(scopeId: string | undefined): string[] {
    try {
      return this.#listRoot(false).filter((name) => {
        const scope = this.#scopes.get(name);
        return scopeId === undefined || scope === undefined || scope === scopeId;
      });
    } catch {
      // The root cannot be listed: the signature read reports it, and the poll retries.
      return [];
    }
  }

  /**
   * One part per mailbox of `scopeId` (all when undefined): its state file's signature, or with
   * `content` the signature of everything in it. Learns the scope of a directory it has not seen
   * by reading its state once; another scope's known directories are not touched.
   */
  #scopedSignature(scopeId: string | undefined, content: boolean): string {
    const root = this.#mailboxRoot;
    const names = this.#listRoot(false);
    const parts: string[] = [];
    for (const name of names) {
      const known = this.#scopes.get(name);
      if (scopeId !== undefined && known !== undefined && known !== scopeId) continue;
      const path = join(root, name);
      const signature = fileSignature(join(path, STATE_FILE));
      if (known === undefined) {
        this.#learn(name, signature);
        const learned = this.#scopes.get(name);
        if (scopeId !== undefined && learned !== undefined && learned !== scopeId) continue;
      }
      parts.push(
        content
          ? `${name}:${[path, ...this.#directories.map((d) => join(path, d))].map((dir) => directorySignature(dir)).join("|")}`
          : `${name}:${signature}`,
      );
    }
    this.#saveIndex();
    return parts.join("|");
  }

  /** Remembers the scope of a mailbox whose state is readable, or that it is not (until it changes). */
  #learn(name: string, signature: string): void {
    if (this.#broken.get(name)?.signature === signature) return;
    try {
      const state = this.readState(join(this.#mailboxRoot, name));
      this.#broken.delete(name);
      if (state) this.#remember(name, state.scopeId, state.label);
    } catch (error) {
      this.#broken.set(name, { signature, error });
    }
  }

  /** Remembers a directory's scope in memory and marks the scope index for writing if it is news. */
  #remember(name: string, scopeId: string, label: string): void {
    if (this.#scopes.get(name) === scopeId && this.#labels.get(name) === label) return;
    this.#scopes.set(name, scopeId);
    // The label is kept only for an entry that is verified (its hash is the name): the scope index
    // writes from #labels alone, so an unverified scope never reaches the file.
    if (mailboxDirName(scopeId, label) === name) {
      this.#labels.set(name, label);
      this.#indexDirty = true;
    } else this.#labels.delete(name);
  }

  /**
   * The mailbox directory names in the root. The watch poll (`force` false) reuses the last
   * listing while the root's mtime and inode are unchanged, the mtime was older than the timestamp
   * granularity when it was listed (so a later change cannot share it), and the listing is younger
   * than `mailbox.rootRelistMaxMs`. That last bound is the worst case for a change a file system
   * or an attribute cache hides from stat (NFS). This process invalidates the listing itself when
   * it creates or removes a mailbox. Scans pass `force`: they act on what they find. A relisting
   * takes the scope of names it has not met from the scope index, so only a name no session has
   * indexed costs a read of its state.json.
   */
  #listRoot(force: boolean): string[] {
    const maxAge = this.#o.settings().mailbox.rootRelistMaxMs;
    const cached = this.#rootListing;
    let info: { mtimeMs: number; ino: number } | undefined;
    try {
      info = statSync(this.#mailboxRoot);
    } catch {
      // Missing or unreadable: the listing below reports it.
    }
    const now = this.#o.clock.now();
    if (
      !force &&
      cached &&
      info &&
      info.mtimeMs === cached.mtimeMs &&
      info.ino === cached.ino &&
      // The listing's clock time is this host's, the mtime is the file system's (an NFS server's):
      // a server clock behind this one can make a fresh mtime look old enough to trust, and one
      // ahead of it delays trusting a listing. A change is then still seen at rootRelistMaxMs.
      cached.at - cached.mtimeMs > ROOT_MTIME_GRANULARITY_MS &&
      now - cached.at >= 0 &&
      now - cached.at < maxAge
    )
      return cached.names;
    const names = listNames(this.#mailboxRoot).filter((name) => MAILBOX_DIR_PATTERN.test(name));
    this.#forget(names);
    this.#indexRead = undefined;
    this.#rootListing = info ? { names, mtimeMs: info.mtimeMs, ino: info.ino, at: now } : undefined;
    this.#learnFromIndex(names);
    return names;
  }

  /** Fills in the scope of listed names nobody here has read yet from the scope index file. */
  #learnFromIndex(names: readonly string[]): void {
    const path = this.#o.scopeIndexPath;
    if (!path || !names.some((n) => !this.#scopes.has(n) && !this.#broken.has(n))) return;
    const unknown = new Set(names.filter((n) => !this.#scopes.has(n) && !this.#broken.has(n)));
    const read = readScopeIndex(path, this.#o.settings().mailbox.scopeIndexLimitBytes, unknown);
    const { entries, ignored } = read;
    // The save that may follow in this pass merges into this read instead of parsing the file again.
    this.#indexRead = read;
    if (ignored !== undefined && !reportedIndexProblems.has(`${path}|${ignored}`)) {
      reportedIndexProblems.add(`${path}|${ignored}`);
      this.#o.logger?.warn(
        `mailbox scope index ${path} ignored: ${ignored}; it is a cache and is rebuilt from the mailboxes' state files, so no action is needed unless this repeats`,
      );
    }
    for (const name of names) {
      const entry = entries.get(name);
      if (entry !== undefined && !this.#scopes.has(name) && !this.#broken.has(name)) {
        this.#scopes.set(name, entry.scopeId);
        this.#labels.set(name, entry.label);
      }
    }
  }

  /**
   * Writes the scope index if scopes were learned since it was last written: the entries this
   * instance knows for the names just listed, merged with the file's entries for those names, so
   * a session that learned less does not drop what another wrote. A lost update only costs a
   * later read of a state.json. A failed write is logged once and not retried until the next learn.
   */
  #saveIndex(): void {
    const path = this.#o.scopeIndexPath;
    if (!path || !this.#indexDirty) return;
    const names = this.#rootListing?.names;
    if (!names) return;
    this.#indexDirty = false;
    try {
      const limit = this.#o.settings().mailbox.scopeIndexLimitBytes;
      // Only entries whose scope and label hash to the directory's name are written: those this
      // instance verified (#labels), and the file's entries for the other names after verifying
      // them here. An unverified scope is never persisted.
      const read = this.#indexRead ?? readScopeIndex(path, limit, new Set());
      this.#indexRead = undefined;
      const onDisk = read.asStored;
      const merged = new Map<string, ScopeIndexEntry>();
      for (const name of names) {
        const scopeId = this.#scopes.get(name);
        const label = this.#labels.get(name);
        const stored = onDisk.get(name);
        if (scopeId !== undefined && label !== undefined) merged.set(name, { scopeId, label });
        else if (stored && mailboxDirName(stored.scopeId, stored.label) === name)
          merged.set(name, stored);
      }
      const same = ([n, e]: [string, ScopeIndexEntry]) =>
        onDisk.get(n)?.scopeId === e.scopeId && onDisk.get(n)?.label === e.label;
      if (merged.size === onDisk.size && [...merged].every(same)) return;
      writeScopeIndex(path, merged, limit);
      this.#indexWriteFailed = false;
    } catch (error) {
      if (!this.#indexWriteFailed)
        this.#o.logger?.warn(
          `mailbox scope index ${path} could not be written (${String(error)}); sessions will read every mailbox's state.json at start until it can. Check the permissions of its directory`,
        );
      this.#indexWriteFailed = true;
      return;
    }
    // The index is written; a leftover temp that cannot be removed is a separate, lesser problem.
    try {
      sweepScopeIndexTemporaries(path, this.retentionCutoff());
    } catch (error) {
      const key = `${path}|sweep|${String(error)}`;
      if (!reportedIndexProblems.has(key)) {
        reportedIndexProblems.add(key);
        this.#o.logger?.warn(
          `mailbox scope index ${path} was written, but a stale temporary file beside it could not be removed (${String(error)}); delete the .mailbox-scope-index.json.*.tmp files in its directory by hand`,
        );
      }
    }
  }

  /** Drops what was learned about directories that are gone. */
  #forget(names: readonly string[]): void {
    if (this.#scopes.size + this.#labels.size + this.#broken.size + this.#stateCache.size === 0)
      return;
    const present = new Set(names);
    for (const file of this.#stateCache.keys())
      if (!present.has(basename(dirname(file)))) this.#stateCache.delete(file);
    for (const map of [this.#scopes, this.#labels, this.#broken])
      for (const name of map.keys()) if (!present.has(name)) map.delete(name);
  }

  #observe(
    dirs: () => string[],
    signature: () => string,
    onChange: (previous: string, next: string) => void,
    options: { skipUnchanged?: boolean } = {},
  ): Unsubscribe {
    const clock = this.#o.clock;
    const logger = this.#o.logger;
    const { watchFallbackPollMs, watchFallbackPollMaxMs } = this.#o.settings().mailbox;
    // The interval doubles while nothing changes, up to the ceiling, and returns to the base on a change.
    const ceiling = Math.max(watchFallbackPollMs, watchFallbackPollMaxMs);
    const watchers = new Map<string, FSWatcher>();
    let stopped = false;
    let pending: TimerHandle | undefined;
    let pollTimer: TimerHandle | undefined;
    let delay = watchFallbackPollMs;
    // Directories whose watch failed for a reason other than a missing directory: the poll is then
    // the only detector for them, so it keeps its base interval. A directory leaves the set when
    // attach watches it again, so one transient error does not pin the base interval for good.
    const degradedDirs = new Set<string>();
    let last = signature();
    // Logged once when reading starts failing and once when it recovers, not on every poll tick.
    let unreadable = false;
    const read = (): string | undefined => {
      try {
        const value = signature();
        if (unreadable) {
          unreadable = false;
          this.#o.logger?.info("mailbox watcher can read its directories again", {
            dirs: dirs(),
          });
        }
        return value;
      } catch (error) {
        if (!unreadable) {
          unreadable = true;
          this.#o.logger?.warn(
            `mailbox watcher cannot read ${dirs().join(", ")} (${String(error)}); it retries every poll tick and logs again once readable. Fix the directory permissions or remove the mailbox.`,
            { dirs: dirs(), error: String(error) },
          );
        }
        return undefined;
      }
    };
    /** Reads the signature; if that added a watch, reads once more so a write before it is seen. */
    const check = (): string | undefined => {
      const first = read();
      if (first === undefined) return undefined;
      return attach() > 0 ? (read() ?? first) : first;
    };
    const deliver = (next: string) => {
      const previous = last;
      last = next;
      // Back to the base interval; a poll already running at it keeps its schedule.
      if (delay !== watchFallbackPollMs) {
        delay = watchFallbackPollMs;
        armPoll();
      }
      try {
        onChange(previous, next);
      } catch (error) {
        this.#o.logger?.warn("mailbox watcher callback threw", { error: String(error) });
      }
    };

    const fire = () => {
      if (stopped) return;
      const next = check();
      if (next === undefined) return;
      if (options.skipUnchanged && next === last) return;
      deliver(next);
    };
    const schedule = () => {
      if (stopped || pending) return;
      // A zero delay coalesces a burst of fs events into one callback.
      pending = clock.setTimeout(() => {
        pending = undefined;
        fire();
      }, 0);
    };
    /** Watches every directory not yet watched, drops the watch of one no longer wanted; returns how many were added. */
    function attach(): number {
      const wanted = new Set(dirs());
      for (const [dir, watcher] of watchers) {
        if (wanted.has(dir)) continue;
        watcher.close();
        watchers.delete(dir);
      }
      // A degraded directory has no watcher to find above, so drop its entry here once unwanted.
      for (const dir of degradedDirs) if (!wanted.has(dir)) degradedDirs.delete(dir);
      let added = 0;
      for (const dir of wanted) {
        if (watchers.has(dir)) continue;
        try {
          const watcher = watch(dir, { persistent: false }, schedule);
          watcher.on("error", () => {
            watcher.close();
            watchers.delete(dir);
            degradedDirs.add(dir);
            // The poll is the only detector now: back to the base interval at once.
            if (delay !== watchFallbackPollMs) {
              delay = watchFallbackPollMs;
              armPoll();
            }
          });
          watchers.set(dir, watcher);
          degradedDirs.delete(dir);
          added += 1;
        } catch (error) {
          // Not there yet (ENOENT) or watching unsupported: the poll below covers it.
          if (isNotFound(error)) degradedDirs.delete(dir);
          else {
            degradedDirs.add(dir);
            logger?.warn("fs.watch unavailable; relying on polling", {
              dir,
              error: String(error),
            });
          }
        }
      }
      return added;
    }
    const tick = () => {
      pollTimer = undefined;
      if (stopped) return;
      // An unreadable directory (EACCES) must not escape the timer callback: `check` logs it once and the next tick retries.
      const next = check();
      if (next !== undefined && next !== last) deliver(next);
      else if (next !== undefined && degradedDirs.size === 0) delay = Math.min(ceiling, delay * 2); // pelegate-protocol: the backoff doubles per quiet tick
      if (pollTimer === undefined) armPoll();
    };
    function armPoll() {
      if (stopped) return;
      pollTimer?.cancel();
      pollTimer = clock.setTimeout(tick, delay);
    }

    attach();
    armPoll();

    return () => {
      stopped = true;
      pollTimer?.cancel();
      pending?.cancel();
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    };
  }

  // -- scan and collect ----------------------------------------------------------------------

  scan(
    scopeId?: string,
    options: StateReadOptions = {},
  ): { entries: MailboxEntry[]; issues: MailboxIssue[] } {
    // Never yields (an infinite batch), so this is the one-pass scan the hot paths call.
    const steps = this.#scanSteps(Number.POSITIVE_INFINITY, scopeId, options.cached === true);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  }

  /**
   * `scan` in steps: the generator yields, holding nothing, after every `batchSize` mailboxes
   * (each listed or read), so the retention pass can give the event loop a turn and a scan over a
   * slow file system never blocks it for the whole store. `scan` is this generator drained, so the
   * read, validate and index logic is one implementation. The result is a snapshot, as for `scan`.
   * Always reads each state fresh: the retention pass decides on what it reads.
   */
  scanBatches(
    batchSize: number,
    scopeId?: string,
  ): Generator<void, { entries: MailboxEntry[]; issues: MailboxIssue[] }, void> {
    return this.#scanSteps(batchSize, scopeId, false);
  }

  *#scanSteps(
    batchSize: number,
    scopeId: string | undefined,
    cached: boolean,
  ): Generator<void, { entries: MailboxEntry[]; issues: MailboxIssue[] }, void> {
    const entries: MailboxEntry[] = [];
    const issues: MailboxIssue[] = [];
    const issueLimit = this.#o.settings().mailbox.issueLimit;
    const found: { path: string; mtimeMs: number }[] = [];
    const names = this.#listRoot(true);
    let listed = 0;
    for (const name of names) {
      if (listed > 0 && listed % batchSize === 0) yield;
      listed += 1;
      const known = this.#scopes.get(name);
      // TODO(#146): a mailbox known to belong to another scope is not opened, so a state that later turns corrupt is no longer reported to this scope's scans; the all-scope retention pass still reports it.
      if (scopeId !== undefined && known !== undefined && known !== scopeId) continue;
      const path = join(this.#mailboxRoot, name);
      try {
        const info = statSync(path);
        if (info.isDirectory()) found.push({ path, mtimeMs: info.mtimeMs });
      } catch (error) {
        if (!isNotFound(error))
          pushIssue(issues, issueLimit, { mailbox: path, message: describe(path, error) });
      }
    }
    // Recently touched mailboxes first, so the bounded issue list reports current failures.
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let read = 0;
    for (const { path } of found) {
      if (read > 0 && read % batchSize === 0) yield;
      read += 1;
      const name = basename(path);
      const signature = fileSignature(join(path, STATE_FILE));
      const broken = this.#broken.get(name);
      try {
        // A state that failed to read is not read again until its file changes; its report stands.
        if (broken?.signature === signature) throw broken.error;
        const state = this.readState(path, { cached });
        this.#broken.delete(name);
        if (state) this.#remember(name, state.scopeId, state.label);
        if (state && (scopeId === undefined || state.scopeId === scopeId))
          entries.push({ mailbox: path, state });
      } catch (error) {
        if (broken?.signature !== signature) this.#broken.set(name, { signature, error });
        pushIssue(issues, issueLimit, {
          mailbox: path,
          file: error instanceof MailboxError ? undefined : join(path, STATE_FILE),
          message: describe(path, error),
        });
      }
    }
    this.#saveIndex();
    return { entries, issues };
  }

  collect(olderThan: number): MailboxGcReport {
    const sweep = this.collectBatches(olderThan, Number.POSITIVE_INFINITY);
    for (;;) {
      const step = sweep.next();
      if (!step.done) continue;
      // One pass has no event loop to spare, so the tombstones it left are deleted here, with
      // any a crashed pass left behind.
      for (const name of listNames(this.#mailboxRoot))
        if (name.startsWith(TOMBSTONE_PREFIX))
          rmSync(join(this.#mailboxRoot, name), { recursive: true, force: true });
      return step.value;
    }
  }

  /**
   * `collect` in steps: it yields (nothing held: no claim, no lock) before each removal attempt
   * after the first, so the caller can give the event loop a turn and a large sweep never blocks it
   * for long (its scan yields every `batchSize` mailboxes).
   * The returned report is the same as `collect`'s.
   * A removed mailbox is renamed to a tombstone (`TOMBSTONE_PREFIX`) under its claim and its files
   * are left there, so a step costs the claim and the checks, not a recursive delete. The tombstone
   * is not a mailbox to any reader (its name is not a mailbox directory name); `sweepTemporaryFiles`
   * deletes it asynchronously, and a tombstone a crash left is deleted by the next sweep.
   * The scan is a snapshot, so each candidate is checked again under its claim: a mailbox resumed
   * during a yield is no longer settled or exited, or no longer past retention, and is kept.
   */
  *collectBatches(olderThan: number, batchSize: number): Generator<void, MailboxGcReport, void> {
    const report: MailboxGcReport = { removed: [], issues: [] };
    // The scan yields too (every `batchSize` mailboxes), so no part of the sweep holds the thread for the whole store.
    const { entries, issues } = yield* this.scanBatches(batchSize);
    report.issues.push(...issues);
    for (const { mailbox, state } of entries) {
      if (state.lifecycle !== "settled" && state.lifecycle !== "exited") continue;
      if (state.updatedAt >= olderThan) continue;
      // A turn before every removal, the first included (the last scan step must not share one), not every `batchSize`: a removal's claim and checks are about 28 file calls (56 ms at 2 ms per call), so five together would block for 0.3 s.
      yield;
      try {
        // A live startup claim means the mailbox is being resumed right now: leave it. The claim
        // is the same durable lock a resume takes, since they share its path. Only the directory
        // chain sync of `claim` is skipped: the directory already exists (if a concurrent delete
        // lands before the lock, its mkdir recreates it empty and the state check below removes it)
        // and the delete that follows would undo any entry that sync persisted.
        const path = this.#assertManaged(mailbox);
        // Not `claim`, which would create a missing directory: a vanished one is skipped, and a link is refused.
        if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
        this.#assertNotLink(path);
        let release: Release;
        try {
          release = this.#claimLock(path);
        } catch (error) {
          if (error instanceof MailboxError && error.code === "MAILBOX_CLAIM_OCCUPIED") continue;
          throw error;
        }
        try {
          const current = this.readState(mailbox);
          if (current === undefined) {
            // Vanished or emptied since the scan; nothing but the claim is left to clean up.
            this.retire(mailbox);
            continue;
          }
          if (
            (current.lifecycle !== "settled" && current.lifecycle !== "exited") ||
            current.updatedAt >= olderThan
          )
            continue;
          // Checked while holding the claim, so a resume cannot slip in between check and delete.
          // Never delete a result the owner has not processed, however old: the owner may just be away.
          if (this.#hasUnprocessedResult(mailbox)) {
            this.#noticeKept(mailbox, report);
            continue;
          }
          this.#kept.delete(mailbox);
          // Retire while still holding the claim, so a resume cannot start writing into a
          // mailbox that is about to disappear. Releasing a claim whose directory is gone is a no-op.
          this.retire(mailbox);
        } finally {
          release();
        }
        report.removed.push(mailbox);
      } catch (error) {
        report.issues.push({ mailbox, message: describe(mailbox, error) });
      }
    }
    return report;
  }

  /**
   * Public so a test can observe that the claim is held at that point, like `remove`; not part of the `MailboxStore` port.
   * Takes a mailbox out of the store with one rename, which is the logical removal (atomic, like
   * the `state.json` unlink `remove` starts with). Its files stay under a tombstone name until
   * `sweepTemporaryFiles` deletes them. The caller holds the claim; the claim lives in the renamed
   * directory and goes with it, and releasing it finds its directory gone.
   */
  retire(mailbox: MailboxId): void {
    const path = this.#assertManaged(mailbox);
    // Like `remove`: nothing may serve this state after the rename. A cached read stats first and
    // would miss anyway, but the entry must not outlive the mailbox. The scope and label maps are
    // left to #forget, as `remove` leaves them: the root relisting this resets prunes them.
    this.#stateCache.delete(join(path, STATE_FILE));
    let renamed = false;
    try {
      renameSync(path, join(dirname(path), `${TOMBSTONE_PREFIX}${basename(path)}.${randomUUID()}`));
      renamed = true;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    this.#modeVerified.delete(path);
    this.#rootListing = undefined;
    if (renamed) this.#announce(path, { kind: "removed" }, performance.now());
  }

  /** Reports a mailbox kept for an unprocessed result once per store instance, not on every sweep. */
  #noticeKept(mailbox: MailboxId, report: MailboxGcReport): void {
    if (this.#kept.has(mailbox)) return;
    // Remembered only once the notice was recorded: one dropped at the issue limit is retried next sweep.
    const pushed = pushIssue(report.issues, this.#o.settings().mailbox.issueLimit, {
      mailbox,
      message: `${mailbox} is past retention but holds a result its owner has not processed, so it was kept; resume the owner session to deliver it, or delete the mailbox by hand if the result is unwanted`,
    });
    if (pushed) this.#kept.add(mailbox);
  }

  /**
   * True when a result record (an owner-bound, collected kind) is not yet processed by the owner.
   * Ids come from file names and the processed set is read once. The set keeps only the last
   * `processedIdLimit` ids, so once it is full an id missing from it whose sequence is below a
   * processed record's in the same directory is taken as forgotten, not unprocessed (the owner
   * delivers in sequence order).
   */
  // Invariant: the owner never marks a later record while an earlier result is undelivered; an unreadable record is quarantined into `rejected/` by `list` (`onInvalid`), not skipped in place, so the listing never has a gap.
  #hasUnprocessedResult(mailbox: MailboxId): boolean {
    const path = this.#assertManaged(mailbox);
    const owned = [...this.#kinds.values()].filter((def) => def.delivery.recipient === "owner");
    const protectedPrefixes = new Set(
      owned
        .filter((def) => def.delivery.retention === "collected")
        .map((def) => def.storage.prefix),
    );
    const ids = this.#readProcessed(mailbox, "owner");
    const processed = new Set(ids);
    const forgetting = ids.length >= this.#o.settings().mailbox.processedIdLimit;
    for (const directory of new Set(owned.map((def) => def.storage.directory))) {
      const prefixes = new Set(
        owned.filter((def) => def.storage.directory === directory).map((def) => def.storage.prefix),
      );
      const candidates: { seq: number; id: string }[] = [];
      let highestProcessed = 0;
      for (const name of listNames(join(path, directory))) {
        const parsed = parseRecordFileName(name);
        if (!parsed || !prefixes.has(parsed.prefix)) continue;
        if (processed.has(parsed.id)) highestProcessed = Math.max(highestProcessed, parsed.seq);
        else if (protectedPrefixes.has(parsed.prefix)) candidates.push(parsed);
      }
      if (candidates.some(({ seq }) => !forgetting || seq > highestProcessed)) return true;
    }
    return false;
  }

  /**
   * Deletes `.<name>.<uuid>.tmp` debris older than `olderThan` from every surviving mailbox and peer
   * inbox. Asynchronous (`node:fs/promises`, one directory at a time): each awaited call returns to the
   * event loop, so a store with thousands of directories never blocks the session, and `signal` ends
   * it between directories. It also deletes the tombstones of mailboxes `collectBatches` removed
   * (mailbox root only). Returns the problems found, bounded by `mailbox.issueLimit`.
   */
  async sweepTemporaryFiles(olderThan: number, signal?: AbortSignal): Promise<MailboxIssue[]> {
    const issueLimit = this.#o.settings().mailbox.issueLimit;
    const issues: MailboxIssue[] = [];
    for (const root of [this.#mailboxRoot, this.#peersRoot]) {
      for (const inbox of await this.#listInboxDirectories(root)) {
        signal?.throwIfAborted();
        try {
          // Never follow a link out of the root: a sweep deletes files.
          if (!(await lstatAsync(inbox)).isDirectory()) continue;
          if (root === this.#mailboxRoot && basename(inbox).startsWith(TOMBSTONE_PREFIX)) {
            // Already logically removed (by a sweep here, or by one that crashed before deleting it).
            await rmAsync(inbox, { recursive: true, force: true });
            continue;
          }
          await sweepStaleTemporaryFilesAsync(inbox, olderThan, signal);
          for (const directory of this.#directories)
            await sweepStaleTemporaryFilesAsync(join(inbox, directory), olderThan, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!isNotFound(error))
            pushIssue(issues, issueLimit, { mailbox: inbox, message: describe(inbox, error) });
        }
      }
    }
    return issues;
  }

  /**
   * The one place that enumerates the directories under an inbox root (the mailbox root or the peers
   * root), so a change of the on-disk layout touches this method and no caller. A missing root is empty.
   */
  async #listInboxDirectories(root: string): Promise<string[]> {
    try {
      return (await readdirAsync(root)).map((name) => join(root, name));
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }
}

// -- helpers ---------------------------------------------------------------------------------

function listNames(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** Appends the issue unless the list is at its limit; returns whether it was appended. */
function pushIssue(issues: MailboxIssue[], limit: number, issue: MailboxIssue): boolean {
  if (issues.length >= limit) return false;
  issues.push(issue);
  return true;
}

function describe(path: string, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return error instanceof MailboxError
    ? text
    : `${path} is unreadable (${text.replace(/\s+/g, " ").trim()}); remove the mailbox with stop_agent or fix its permissions`;
}

/** Read failures that mean the file's content is bad, as opposed to the disk being unreadable. */
function isRejectable(error: MailboxError): boolean {
  return error.code === "FILE_CORRUPT" || error.code === "RECORD_TOO_LARGE";
}

/** The cause a quarantined record is reported with; a too-large one also says what to do. */
function rejectionCause(error: MailboxError, def: AnyKindDef): string {
  const reason = error.reason ?? error.message;
  if (error.code !== "RECORD_TOO_LARGE") return reason;
  return `${reason} (the ${def.storage.sizeLimitKey} limit); a record over it is quarantined permanently, because it would otherwise block the mailbox forever. If the limit was lowered, raise ${def.storage.sizeLimitKey} and move the file back from rejected/, then restart pi (or /reload), because the watcher's position is kept in memory.`;
}

function fileSignature(path: string): string {
  try {
    const info = statSync(path);
    // The inode distinguishes two atomic rewrites that share a coarse mtime and a size.
    return `${info.mtimeMs}/${info.size}/${info.ino}`;
  } catch {
    return "-";
  }
}

function directorySignature(directory: string): string {
  return listNames(directory)
    .filter((name) => !name.endsWith(".tmp") && name !== REJECTED_DIR)
    .sort()
    .map((name) => `${name}:${fileSignature(join(directory, name))}`)
    .join(",");
}

const STATE_FILES: ReadonlySet<string> = new Set([STATE_FILE, BOOTSTRAP_FILE, STARTUP_FILE]);
const PROCESSED_FILES: ReadonlySet<string> = new Set(SIDES.map(processedFile));

/** A directory signature's entries, by name; a name never holds ',' and a file signature never ':'. */
function signatureEntries(directory: string): Map<string, string> {
  const entries = new Map<string, string>();
  if (directory === "") return entries;
  for (const entry of directory.split(",")) {
    const at = entry.lastIndexOf(":");
    entries.set(entry.slice(0, at), entry.slice(at + 1));
  }
  return entries;
}

/**
 * What changed between two signatures of one mailbox that `watch` read: the mailbox directory's
 * signature, then each kind directory's, joined by '|'. Signatures of another shape (a file name
 * holding a separator) come back as `other`, which every notice explains.
 */
export function contentChanges(
  previous: string,
  next: string,
  directories: readonly string[],
): ContentChange[] {
  if (previous === next) return [];
  const before = previous.split("|");
  const after = next.split("|");
  const parts = directories.length + 1;
  if (before.length !== parts || after.length !== parts) return ["other"];
  const found = new Set<ContentChange>();
  for (let i = 0; i < parts; i++) {
    if (before[i] === after[i]) continue;
    const old = signatureEntries(before[i]!);
    const now = signatureEntries(after[i]!);
    const directory = i === 0 ? undefined : directories[i - 1]!;
    const classify = (name: string, was: string | undefined, is: string | undefined): void => {
      if (was === is) return;
      if (directory === undefined) {
        // A kind directory's own entry moves with its content, which its own part reports.
        if (directories.includes(name)) return;
        found.add(
          STATE_FILES.has(name) ? "state" : PROCESSED_FILES.has(name) ? "processed" : "other",
        );
        return;
      }
      // The counter moves before the record is renamed in: the rename is the change (#293).
      if (name === SEQ_FILE) return;
      if (!parseRecordFileName(name) || (was !== undefined && is !== undefined)) found.add("other");
      else found.add(is === undefined ? `deleted:${directory}` : `record:${directory}`);
    };
    for (const [name, is] of now) classify(name, old.get(name), is);
    for (const [name, was] of old) if (!now.has(name)) classify(name, was, undefined);
  }
  return [...found];
}

function assertValid(schema: TSchema, value: unknown, what: string): void {
  if (Value.Check(schema, value)) return;
  const first = Value.Errors(schema, value)[0] as
    | { instancePath?: string; message: string }
    | undefined;
  throw new MailboxError(
    "RECORD_INVALID",
    `${what} does not match its schema${first ? ` (${first.instancePath || "/"}: ${first.message})` : ""}; fix the field and write it again`,
  );
}

/**
 * Reads and validates one JSON file; undefined when missing. Throws MailboxError when corrupt.
 * Unknown extra fields (#101) are accepted and stripped. The strict check is the fast path: only a
 * record that fails it pays for the tolerant check and the clean, which is far costlier per read.
 */
function readValidated(
  file: string,
  schema: TSchema,
  limit: number,
  known?: Stats,
): unknown | undefined {
  let text: string;
  try {
    const size = (known ?? statSync(file)).size;
    if (size > limit)
      throw unreadable(
        "RECORD_TOO_LARGE",
        `${file} is ${size} bytes, over its limit of ${limit}`,
        "remove the mailbox with stop_agent or raise the matching mailbox.*LimitBytes setting",
      );
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw unreadable(
      "FILE_CORRUPT",
      `${file} is not valid JSON (${(error as Error).message})`,
      "remove the mailbox with stop_agent",
      error,
    );
  }
  try {
    if (!Value.Check(schema, value)) {
      assertValid(tolerant(schema), value, file);
      value = Value.Clean(schema, value);
    }
  } catch (error) {
    throw unreadable(
      "FILE_CORRUPT",
      (error as Error).message.replace(/; fix the field and write it again$/, ""),
      "remove the mailbox with stop_agent",
      error,
    );
  }
  return value;
}
