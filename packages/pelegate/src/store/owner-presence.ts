// Which processes own which sessions (#26): `<dataRoot>/owners/<sha256 of the session id>/<id>.json`,
// one record per claiming process.
//
// Decisions:
// - hc cannot show an owner that runs outside it, so recovery needs its own proof of death. The
//   proof is the lock code's process identity (pid, plus boot id and start ticks on Linux), judged
//   only on the host that wrote it (host identity) and, on Linux, in the same pid namespace.
// - Anything doubtful is `unproven`, which keeps the owner's children: another or an unknown host,
//   another pid namespace, an unreadable record, a probe that fails.
// - One file per process, because several may hold one session id at once. The owner is `dead` only
//   when all of them are.
// - A process that stops owning a session says so (`left`). That is proof on any host, and it covers
//   /new and /fork, after which the pid lives on under another session.
// - `prune` bounds the folder. Of a session no mailbox names it removes records of gone processes at
//   once and unproven ones not written for `mailbox.retentionMs`, never a live one; a living owner
//   whose record went unproven writes it again on its next retention round. It also removes old
//   temporary files and empty directories. A record that keeps agents, because a mailbox names its
//   session, stays.
// - Removal unlinks single files and then an empty directory, never a tree (R18), and nothing behind
//   a symlink is read or removed.
// - An owner in `hc` that crashed and whose host identifier no longer matches (hostname,
//   PELEGATE_HOST_ID or the state directory changed, or none) is unproven, so its agents are kept.
//   Its terminal being gone does not prove the process is: a detached process outlives it.
// - On /reload the record reads as left between the old services' `leave` and the new claim. A sweep
//   in that moment may stop an agent of an owner outside `hc` already silent past the TTL.
// - Without start ticks (macOS) a reused pid reads as alive: the children are kept until that
//   process exits.

import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { OwnerPresence, OwnerVerdict } from "../ports/store.ts";
import { makeDirectoryDurable, PRIVATE_DIR_MODE, writeFileAtomically } from "./fs-atomic.ts";
import { processOwnerExists, readLinuxBirth } from "./lock.ts";
import { isNotFound } from "./paths.ts";

const SESSION_DIR = /^[0-9a-f]{64}$/; // pelegate-protocol: a session's directory is the sha256 of its id
const RECORD_SUFFIX = ".json"; // pelegate-protocol: owner record file name suffix
const TEMPORARY_SUFFIX = ".tmp"; // pelegate-protocol: suffix of writeFileAtomically's temporary files

export interface ProcessIdentity {
  pid: number;
  linuxBirth?: { bootId: string; startTicks: string };
  /** Linux only: `pid` means something only inside this namespace. */
  pidNamespace?: string;
}

interface OwnerRecord extends ProcessIdentity {
  version: 1;
  sessionId: string;
  hostId?: string;
  left?: boolean;
}

/** The process facts, injectable so a test can stand for a crashed, foreign or reused process. */
export interface ProcessProbe {
  self(): ProcessIdentity;
  /** Whether the process still runs; throws when that cannot be told. */
  runs(identity: ProcessIdentity & { id: string }): boolean;
}

export const nodeProcessProbe: ProcessProbe = {
  self: () => {
    if (process.platform !== "linux") return { pid: process.pid };
    return {
      pid: process.pid,
      linuxBirth: readLinuxBirth(process.pid)!,
      pidNamespace: readlinkSync("/proc/self/ns/pid"),
    };
  },
  runs: (identity) => processOwnerExists(identity),
};

export interface FileOwnerPresenceOptions {
  /** `<dataRoot>/owners`. */
  root: string;
  /** This host's identifier; undefined when unavailable, which leaves every live record unproven. */
  hostId: () => string | undefined;
  probe?: ProcessProbe;
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class FileOwnerPresence implements OwnerPresence {
  readonly #root: string;
  readonly #hostId: () => string | undefined;
  readonly #probe: ProcessProbe;
  /** Names this process's record in every session it claims. */
  readonly #id = randomUUID();
  readonly #claimed = new Set<string>();
  #left = false;

  constructor(options: FileOwnerPresenceOptions) {
    this.#root = options.root;
    this.#hostId = options.hostId;
    this.#probe = options.probe ?? nodeProcessProbe;
  }

  claim(sessionId: string): void {
    if (this.#left) return;
    const directory = this.#directory(sessionId);
    try {
      makeDirectoryDurable(directory, dirname(this.#root), PRIVATE_DIR_MODE);
      // Earlier runs of this session, proven over. Removed before the write, so that a write that
      // fails (a full disk) does not leave them to speak for this process.
      for (const { path, record } of this.#records(directory))
        if (record !== undefined && this.#judgeOne(record) === "dead") remove(path);
      this.#write(sessionId, false);
      this.#claimed.add(sessionId);
    } catch (error) {
      throw new Error(
        `Cannot record under ${directory} that this process owns session ${sessionId}: ${describe(error)}. Until it is recorded, another session may stop this session's idle agents after delegation.orphanTtlMs; make the directory writable and run /reload.`,
        { cause: error },
      );
    }
  }

  leave(): void {
    this.#left = true;
    for (const sessionId of this.#claimed) {
      try {
        this.#write(sessionId, true);
      } catch (error) {
        throw new Error(
          `Cannot record under ${this.#directory(sessionId)} that this process left session ${sessionId}: ${describe(error)}. Its agents are not stopped as orphans while this process runs; make the directory writable, or stop them with stop_agent after /resume.`,
          { cause: error },
        );
      }
    }
    this.#claimed.clear();
  }

  judge(sessionId: string): OwnerVerdict {
    return this.#judgeDirectory(this.#directory(sessionId));
  }

  prune(owning: ReadonlySet<string>, olderThan: number): void {
    let names: string[];
    try {
      if (!lstatSync(this.#root).isDirectory()) throw new Error(`${this.#root} is not a directory`);
      names = readdirSync(this.#root);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    const named = new Set([...owning].map((sessionId) => this.#directory(sessionId)));
    for (const name of names) {
      const directory = join(this.#root, name);
      if (SESSION_DIR.test(name)) this.#pruneSession(directory, named.has(directory), olderThan);
    }
  }

  #pruneSession(directory: string, named: boolean, olderThan: number): void {
    const stats = lstatSync(directory, { throwIfNoEntry: false });
    if (!stats?.isDirectory()) return;
    const old = (path: string): boolean => {
      const mtime = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;
      return mtime !== undefined && mtime < olderThan;
    };
    // Read before anything is removed, which makes the directory recent.
    let empty = stats.mtimeMs < olderThan;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (name.startsWith(".")) {
        if (name.endsWith(TEMPORARY_SUFFIX) && old(path)) remove(path);
      } else if (name.endsWith(RECORD_SUFFIX) && !named) {
        const record = readRecord(path);
        const verdict = record === undefined ? "unproven" : this.#judgeOne(record);
        if (verdict === "dead" || (verdict === "unproven" && old(path))) {
          remove(path);
          empty = true;
        }
      }
    }
    if (!empty || readdirSync(directory).length > 0) return;
    try {
      rmdirSync(directory);
    } catch (error) {
      // A process claiming the session right now keeps its directory.
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOTEMPTY" && code !== "ENOENT") throw error;
    }
  }

  #directory(sessionId: string): string {
    return join(this.#root, createHash("sha256").update(sessionId).digest("hex"));
  }

  #write(sessionId: string, left: boolean): void {
    const hostId = this.#hostId();
    const record: OwnerRecord = {
      version: 1,
      sessionId,
      ...this.#probe.self(),
      ...(hostId === undefined ? {} : { hostId }),
      ...(left ? { left } : {}),
    };
    writeFileAtomically(
      join(this.#directory(sessionId), `${this.#id}${RECORD_SUFFIX}`),
      JSON.stringify(record),
    );
  }

  /** The record files of one session; `record` is undefined for one that cannot be read. */
  #records(directory: string): { path: string; record: OwnerRecord | undefined }[] {
    for (const path of [this.#root, directory])
      if (!lstatSync(path).isDirectory()) throw new Error(`${path} is not a directory`);
    return readdirSync(directory)
      .filter((name) => !name.startsWith(".") && name.endsWith(RECORD_SUFFIX))
      .map((name) => {
        const path = join(directory, name);
        return { path, record: readRecord(path) };
      });
  }

  #judgeDirectory(directory: string): OwnerVerdict {
    let records;
    try {
      records = this.#records(directory);
    } catch (error) {
      return isNotFound(error) ? "unrecorded" : "unproven";
    }
    return this.#judge(records);
  }

  #judge(records: readonly { record: OwnerRecord | undefined }[]): OwnerVerdict {
    if (records.length === 0) return "unrecorded";
    const verdicts = records.map(({ record }) =>
      record === undefined ? "unproven" : this.#judgeOne(record),
    );
    if (verdicts.includes("alive")) return "alive";
    return verdicts.includes("unproven") ? "unproven" : "dead";
  }

  #judgeOne(record: OwnerRecord): "alive" | "dead" | "unproven" {
    if (record.left === true) return "dead";
    const hostId = this.#hostId();
    if (hostId === undefined || record.hostId !== hostId) return "unproven";
    try {
      if (record.pidNamespace !== this.#probe.self().pidNamespace) return "unproven";
      return this.#probe.runs({ ...record, id: this.#id }) ? "alive" : "dead";
    } catch {
      return "unproven";
    }
  }
}

/** Unlinks `path`; another process may have done so first. */
function remove(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

function readRecord(path: string): OwnerRecord | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<OwnerRecord> | null;
    return value?.version === 1 &&
      typeof value.sessionId === "string" &&
      Number.isInteger(value.pid) &&
      value.pid! > 0
      ? (value as OwnerRecord)
      : undefined;
  } catch {
    return undefined; // Unreadable is unproven, which keeps the children.
  }
}
