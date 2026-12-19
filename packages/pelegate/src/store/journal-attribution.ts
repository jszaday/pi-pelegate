// What explains a change no notice announced (docs/design-mailbox-journal.md sections 7.2 and 13,
// slices 6 and 7). Shared by the shadow comparison (store/journal-shadow.ts) and the owner's
// unannounced-writer alert (services/journal-alerts.ts, through the MissAttribution port).
//
// Decisions:
// - The shadow's rule (explainsMiss): a miss is explained, so not blamed on an older build, by a
//   fresh presence record that reports dropped notices or a failing writer (a closed writer's record
//   kept as evidence included, #271), or by a fresh record of this host whose writer is proven dead
//   by its series lock (#291). The rule and its residuals are the shadow's (section 13, slice 6);
//   it moved here unchanged, so the shadow's counters stay comparable with slice 6a's.
// - The alert's rule (writerFailedOrDied) leaves the reported drops out: the count is cumulative
//   for a writer's life, so one old drop would excuse every later miss on the data root; the
//   follower reports a rise in it as a `drops` reason, which the alert reads instead. A record
//   counts when it was fresh at the start of the interval the change was made in, or later, so a
//   writer that died early in a reconcile interval is still judged by its series lock when the
//   change is judged, up to journal.reconcileMs plus journal.noticeGraceMs later.
// - Never throws: an unreadable directory or record yields what could be read.
import { join } from "node:path";
import type { MissAttribution } from "../ports/journal-alerts.ts";
import type { Settings } from "../settings/schema.ts";
import { isIdentifier } from "../journal/format.ts";
import { isNotFound, nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { journalSeriesLockPath } from "./journal-notifier.ts";
import { readJournalLockStatus } from "./lock.ts";

const REGISTRY_DIR = "registry"; // pelegate-protocol: the presence registry directory directly under the journal directory
/** A death proof a later refresh of the same record contradicted. */
const REFUTED = "refuted";

/** The fields of a presence record read here (store/journal-notifier.ts writes them). */
type RegistryRecord = {
  series?: unknown;
  runId?: unknown;
  pid?: unknown;
  refreshedAt?: unknown;
  stats?: { dropped?: unknown; state?: unknown };
};

export interface JournalAttributionOptions {
  /** `<dataRoot>/journal`. */
  journalDir: string;
  /** `<dataRoot>/locks`: the series locks (death proofs). */
  locksDir: string;
  /** This host's identifier: only its writers can be proven dead. */
  hostId: string;
  settings: () => Settings;
  fs?: JournalFs;
  /** Told of a listing that failed for a reason other than absence; for the caller's log. */
  report?: (what: string, error: unknown) => void;
}

const refreshedAt = (r: RegistryRecord): number =>
  typeof r.refreshedAt === "number"
    ? r.refreshedAt
    : typeof r.refreshedAt === "string"
      ? Date.parse(r.refreshedAt)
      : Number.NaN;

export class RegistryAttribution implements MissAttribution {
  readonly #o: JournalAttributionOptions;
  readonly #fs: JournalFs;
  /**
   * Registry records whose writer was proven dead, by `<host>/<file>`: the refresh time the record
   * showed then, or REFUTED once it was refreshed after that.
   */
  readonly #deaths = new Map<string, number | typeof REFUTED>();

  constructor(options: JournalAttributionOptions) {
    this.#o = options;
    this.#fs = options.fs ?? nodeJournalFs;
  }

  /**
   * The shadow's rule: whether a fresh registry record explains a miss. It reports dropped notices
   * or a failing writer, or it is this host's and its writer is proven dead (#291).
   */
  explainsMiss(now: number): boolean {
    return this.#explains(now, true);
  }

  // TODO(#315): a writer on another host killed between a store write and its notice cannot be
  // proven dead from here, so its lost notices raise the owner's "update pelegate" alert (once per
  // journal.quietWindowMs) although nothing older is running; the miss itself is found by the
  // reconcile scan and nothing is lost.
  writerFailedOrDied(since: number): boolean {
    return this.#explains(since, false);
  }

  /**
   * A record fresh at `asOf` (or later) whose writer is failing, reports drops (`drops`), or is
   * proven dead. The reported state is read first; a death is proven only when none explains the
   * miss, since the proof costs a lock read per record.
   */
  #explains(asOf: number, drops: boolean): boolean {
    try {
      const { records, listed, complete } = this.#fresh(asOf);
      const unexplained: { key: string; host: string; record: RegistryRecord; at: number }[] = [];
      for (const entry of records) {
        const dropped = entry.record.stats?.dropped;
        // A writer in state failing explains a miss before it has counted anything.
        if (entry.record.stats?.state === "failing") return true;
        if (drops && typeof dropped === "number" && dropped > 0) return true;
        unexplained.push(entry);
      }
      // A record gone from a complete listing needs no memory of its proof.
      if (complete) {
        for (const key of this.#deaths.keys()) if (!listed.has(key)) this.#deaths.delete(key);
      }
      return unexplained.some(({ key, host, record, at }) =>
        this.#writerDead(key, host, record, at),
      );
    } catch (error) {
      this.#report("registry", error);
      return false;
    }
  }

  /**
   * Every host's presence records fresh at `asOf` or later (refreshed within journal.registryStaleMs
   * before it, or after it), and whether every listing worked.
   */
  #fresh(asOf: number): {
    records: { key: string; host: string; record: RegistryRecord; at: number }[];
    /** Every record file listed, fresh or not. */
    listed: Set<string>;
    complete: boolean;
  } {
    const { registryStaleMs } = this.#o.settings().journal;
    const root = join(this.#o.journalDir, REGISTRY_DIR);
    let complete = true;
    const records: { key: string; host: string; record: RegistryRecord; at: number }[] = [];
    const listed = new Set<string>();
    const failed = (): void => void (complete = false);
    for (const host of this.#list(root, failed)) {
      for (const file of this.#list(join(root, host), failed)) {
        listed.add(`${host}/${file}`);
        let value: unknown;
        try {
          value = JSON.parse(
            Buffer.from(this.#fs.readFile(join(root, host, file))).toString("utf8"),
          );
        } catch {
          continue;
        }
        const record = value as RegistryRecord | null;
        if (!record) continue;
        const at = refreshedAt(record);
        if (!Number.isFinite(at) || asOf - at > registryStaleMs) continue;
        records.push({ key: `${host}/${file}`, host, record, at });
      }
    }
    return { records, listed, complete };
  }

  /**
   * Whether the writer of a fresh registry record is proven dead (#291): the series lock it holds
   * for its life must be recorded for this host, name the record's run and pid, and be judged gone
   * here by the lock code (pid plus Linux boot id and start ticks). A record refreshed after its
   * writer was proven dead refutes the proof (a live writer in another PID namespace, #40) and is
   * never trusted again. Anything unproven is not a death.
   */
  #writerDead(key: string, host: string, r: RegistryRecord, at: number): boolean {
    // The series names the lock's path, so it must be one path segment.
    if (!isIdentifier(r.series)) return false;
    let status: ReturnType<typeof readJournalLockStatus>;
    try {
      status = readJournalLockStatus(
        journalSeriesLockPath(this.#o.locksDir, host, r.series),
        this.#o.hostId,
        "journal series lock",
      );
    } catch {
      // Unreadable or unverifiable (e.g. a live pid with no birth record): no proof.
      return false;
    }
    // `live` is false only for a holder recorded for this host and judged gone here. Host ids may
    // contain `-`, so the lock's name does not settle whose it is: its recorded host must match.
    if (
      status?.live !== false ||
      status.hostId !== host ||
      status.runId !== r.runId ||
      status.claim.pid !== r.pid
    )
      return false;
    const proven = this.#deaths.get(key);
    if (proven !== undefined && proven !== at) {
      this.#deaths.set(key, REFUTED);
      return false;
    }
    this.#deaths.set(key, at);
    return true;
  }

  #list(dir: string, failed?: () => void): string[] {
    try {
      return this.#fs.list(dir);
    } catch (error) {
      if (!isNotFound(error)) {
        failed?.();
        this.#report("list", error);
      }
      return [];
    }
  }

  #report(what: string, error: unknown): void {
    try {
      this.#o.report?.(what, error);
    } catch {}
  }
}
