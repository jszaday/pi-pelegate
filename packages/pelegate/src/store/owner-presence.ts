// Which processes own which sessions (#26): `<dataRoot>/owners/<sha256 of the session id>/<id>.json`,
// one record per claiming process.
//
// Decisions:
// - hc cannot show an owner that runs outside it, so recovery needs its own proof of death. The
//   proof is the lock code's process identity (pid, plus boot id and start ticks on Linux), judged
//   only on the host that wrote it (host identity) and, on Linux, in the same pid namespace.
// - A record whose host identifier does not match (hostname, PELEGATE_HOST_ID or the state directory
//   changed, or none) is still proven gone when all of these hold: the hc terminal its process ran
//   in is not live on the core it recorded, which is the core read now; no process here has its pid;
//   and the pid namespace and, on Linux, the boot id are the same. The terminal alone proves
//   nothing, since a detached process outlives it; the pid alone proves nothing on another machine.
// - That the same core means the same machine: the id compared is the connected core's own
//   (server.status), never that of a machine added to it, whose terminals are addressed
//   `machine/tN` and whose processes read their own core's id (HC_TERMINAL_ID is trusted only with
//   that core's socket). hc keeps the id with a machine id and makes a new one on another machine
//   (seen in hc 0.1.23), so a shared state directory does not repeat it. Machines cloned with the
//   same machine id and state would, and on macOS, which has no boot id, nothing else tells them
//   apart.
// - Anything doubtful is `unproven`, which keeps the owner's children: another or an unknown host,
//   another pid namespace, an unreadable record, a probe that fails.
// - One file per process, because several may hold one session id at once. The owner is `dead` only
//   when all of them are.
// - A process that stops owning a session says so (`left`). That is proof on any host, and it covers
//   /new and /fork, after which the pid lives on under another session.
// - `prune` bounds the folder. Of a session no mailbox names it removes records of gone processes at
//   once and unproven ones not written for `mailbox.retentionMs`, never a live one; a living owner
//   whose record went unproven writes it again on its next retention round. A child session has no
//   such round; that is safe, since a record is pruned only when no mailbox names its session: the
//   child had no agents then, and later ones are kept while its terminal is live. `prune` also
//   removes old temporary files and empty directories. A record that keeps agents, because a mailbox
//   names its session, stays.
// - Known, very rare: a cleanup can remove an old empty directory between a claim's mkdir and its
//   write. That claim fails, and a child session does not retry.
// - Removal unlinks single files and then an empty directory, never a tree (R18), and nothing behind
//   a symlink is read or removed.
// - Left unproven, so their agents are kept, among records of another host identifier: after a
//   reboot on Linux (another boot id), a pid since taken by another process, and a record with no
//   terminal (an owner outside hc, or one that never read its core).
// - On /reload the record reads as left between the old services' `leave` and the new claim. A sweep
//   in that moment may stop an agent of an owner outside `hc` already silent past the TTL.
// - Without start ticks (macOS) a reused pid reads as alive: the children are kept until that
//   process exits.

import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GoneTerminals, OwnerPresence, OwnerTerminal, OwnerVerdict } from "../ports/store.ts";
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
  /** The process's own hc terminal, and that core's id. */
  terminalId?: string;
  coreId?: string;
  left?: boolean;
}

/** The process facts, injectable so a test can stand for a crashed, foreign or reused process. */
export interface ProcessProbe {
  self(): ProcessIdentity;
  /** Whether the process still runs; throws when that cannot be told. */
  runs(identity: ProcessIdentity & { id: string }): boolean;
  /** Whether any process has this pid; throws when that cannot be told. */
  present(pid: number): boolean;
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
  present: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true; // another user's process
      throw error;
    }
  },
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
  #own: OwnerTerminal | undefined;

  constructor(options: FileOwnerPresenceOptions) {
    this.#root = options.root;
    this.#hostId = options.hostId;
    this.#probe = options.probe ?? nodeProcessProbe;
  }

  claim(sessionId: string, own?: OwnerTerminal): void {
    if (this.#left) return;
    this.#own = own ?? this.#own;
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

  terminals(sessionId: string, coreId: string): string[] {
    let records;
    try {
      records = this.#records(this.#directory(sessionId));
    } catch {
      return []; // No terminal to ask about; `judge` reports what the folder is.
    }
    const named = records.flatMap(({ record }) =>
      record?.coreId === coreId && record.terminalId !== undefined ? [record.terminalId] : [],
    );
    return [...new Set(named)];
  }

  judge(sessionId: string, hc?: GoneTerminals): OwnerVerdict {
    return this.#judgeDirectory(this.#directory(sessionId), hc);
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
      ...this.#own,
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

  #judgeDirectory(directory: string, hc?: GoneTerminals): OwnerVerdict {
    let records;
    try {
      records = this.#records(directory);
    } catch (error) {
      return isNotFound(error) ? "unrecorded" : "unproven";
    }
    if (records.length === 0) return "unrecorded";
    const verdicts = records.map(({ record }) =>
      record === undefined ? "unproven" : this.#judgeOne(record, hc),
    );
    if (verdicts.includes("alive")) return "alive";
    return verdicts.includes("unproven") ? "unproven" : "dead";
  }

  #judgeOne(record: OwnerRecord, hc?: GoneTerminals): "alive" | "dead" | "unproven" {
    if (record.left === true) return "dead";
    const hostId = this.#hostId();
    try {
      if (hostId === undefined || record.hostId !== hostId)
        return this.#goneWithTerminal(record, hc) ? "dead" : "unproven";
      if (record.pidNamespace !== this.#probe.self().pidNamespace) return "unproven";
      return this.#probe.runs({ ...record, id: this.#id }) ? "alive" : "dead";
    } catch {
      return "unproven";
    }
  }

  /** The proof for a record of another host identifier (see the header). */
  #goneWithTerminal(record: OwnerRecord, hc: GoneTerminals | undefined): boolean {
    if (hc === undefined || record.coreId !== hc.coreId) return false;
    if (record.terminalId === undefined || !hc.gone.has(record.terminalId)) return false;
    const self = this.#probe.self();
    return (
      record.pidNamespace === self.pidNamespace &&
      record.linuxBirth?.bootId === self.linuxBirth?.bootId &&
      !this.#probe.present(record.pid)
    );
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
