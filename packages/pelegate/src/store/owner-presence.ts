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
// - Removal unlinks the record files it has read and removes the then empty directory, never a tree
//   (R18), and nothing behind a symlink is read or removed.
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
      this.#write(sessionId, false);
      this.#claimed.add(sessionId);
      // Earlier runs of this session, proven over: this record now speaks for it.
      for (const { path, record } of this.#records(directory))
        if (record !== undefined && this.#judgeOne(record) === "dead") unlinkSync(path);
    } catch (error) {
      throw new Error(
        `Cannot record under ${directory} that this process owns session ${sessionId}: ${describe(error)}. Its agents are not stopped as orphans for lack of the record; make the directory writable and run /reload.`,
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

  departed(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.#root);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const sessions: string[] = [];
    for (const name of names) {
      if (!SESSION_DIR.test(name)) continue;
      const directory = join(this.#root, name);
      if (this.#judgeDirectory(directory) !== "dead") continue;
      const first = this.#records(directory)[0]?.record;
      if (first !== undefined) sessions.push(first.sessionId);
    }
    return sessions;
  }

  forget(sessionId: string): void {
    const directory = this.#directory(sessionId);
    // Only the records judged here are removed, never one written since.
    const records = this.#records(directory);
    if (this.#judge(records) !== "dead") return;
    for (const { path } of records) unlinkSync(path);
    try {
      rmdirSync(directory);
    } catch (error) {
      // A process claiming the session right now keeps its directory.
      if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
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
