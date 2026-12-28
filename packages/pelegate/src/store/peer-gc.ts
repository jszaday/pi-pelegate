// Peer-inbox retention (amendments M5, R3, R18). `MailboxStore.collect` covers agent mailboxes only;
// this sweeps `<dataRoot>/peers`: it deletes processed peer messages older than the cutoff from the
// inboxes of live peers, and removes whole inboxes of sessions with no live labelled terminal once
// nothing was written to them for `peers.deadInboxGraceMs`, or for `mailbox.retentionMs` when the
// session is not known to have run under the sweeping hc core.
//
// Decisions:
// - Liveness comes from the caller (PeerService lists hc), because store/ may not talk to hc. The
//   caller always includes its own session id, so a session never removes its own inbox.
// - A session missing from the list is only known to be gone if it ran under the listed core: a
//   data root can be shared with another core (a shared home directory, a second core on this
//   machine) whose sessions this one cannot see (#379, the rule R17 states for terminals). So each
//   session's service writes the id of its core to `core.json` in its inbox (`markCore`, which
//   creates the inbox). It is added before a sweep, the first one soon after start, and renewed
//   before every later one and after every label retry that succeeds; the service's own sweeps
//   skip it while the last label failed. This also keeps a live session's inbox recent for the
//   other cores. It is removed (`unmarkCore`) at `start`, because the session may have moved to
//   another core since an earlier run, when a label fails, when the core's id cannot be read after
//   a label retry, and when writing it fails; `stop` leaves it. An inbox with another id, or none
//   that can be read (an older build, one a sender just created, a session not swept yet or not
//   labelled), is kept for the longer `mailbox.retentionMs`, so storage stays bounded when a core
//   is gone for good. The write takes no lock: the session is live on the core it names,
//   and the sweep reads the id again under the inbox's locks.
// - Confinement: the peers root must resolve (realpath) inside the data root's realpath and must
//   not itself be a symlink; otherwise nothing is touched and the sweep reports why. Every entry is
//   checked with lstat: a symlink is refused and reported, never followed or removed (the user
//   decides), and an entry whose realpath leaves the peers root is refused.
// - Removal goes through `MailboxStore.remove`/`delete`, which re-check that the path sits directly
//   under the peers root and is not a link, so the check is made twice, right before acting.
// - A timestamp more than `peers.futureTimestampToleranceMs` ahead of the wall clock (a sender's createdAt,
//   an mtime from a broken clock or a restored backup) is ignored: a processed message with such a
//   createdAt counts as old, and such an mtime does not count as a recent write. Without this one
//   bad clock pins the message or the dead inbox forever.
// - Removal of a dead inbox re-checks those mtimes under the inbox's sequence locks (the `stillDead`
//   argument of `MailboxStore.remove`), so a message appended between the check and the delete
//   keeps the inbox. A busy sequence lock (a writer is active) also keeps it: the sweep does not wait
//   and the next sweep tries again.
// - The dead-inbox grace uses the newest mtime of the inbox and its record directory, so a message
//   written to a peer that is still starting (not yet labelled) is not removed under it.

import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, isAbsolute } from "node:path";
import { peerMessage } from "../kinds/peer-message.ts";
import type { MailboxStore } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import {
  makeDirectoryDurable,
  PRIVATE_DIR_MODE,
  readBoundedRegularFile,
  writeFileAtomically,
} from "./fs-atomic.ts";
import { isNotFound } from "./paths.ts";

/** In a peer inbox: `{ version: 1, coreId }`, the hc core its session last ran under. */
export const PEER_CORE_FILE = "core.json";

export interface PeerGcInput {
  /** Session ids with a live terminal carrying `pelegate.peer`, plus the caller's own. */
  liveSessionIds: ReadonlySet<string>;
  /** hc's id for the core that `liveSessionIds` was read from. */
  coreId: string;
  /** Processed messages created before this epoch-ms time are deleted (`mailbox.retentionMs`). */
  olderThan: number;
  /**
   * Inboxes of dead sessions of core `coreId` last written before this epoch-ms time are removed;
   * those of any other core only when also last written before `olderThan`.
   */
  deadBefore: number;
}

export interface PeerGcReport {
  /** Session ids whose inbox was removed. */
  removedInboxes: string[];
  removedMessages: number;
  /** Cause-and-action messages, capped at `mailbox.issueLimit`. */
  issues: string[];
}

export interface FilePeerInboxCollectorOptions {
  /** `<dataRoot>/peers`, the same path the store was built with. */
  peersRoot: string;
  /** `<agentDir>/pelegate`; nothing outside its realpath is ever touched. */
  dataRoot: string;
  store: MailboxStore;
  settings: () => Settings;
  /**
   * Wall-clock epoch ms, the clock file mtimes and sender timestamps are compared against (not the
   * injected policy clock, which a test or a skew may move). Default: `Date.now`.
   */
  wallClock?: () => number;
}

const describe = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();

/** The random part of `writeFileAtomically`'s temporary file names. */
const TEMPORARY_ID = /\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\.tmp)/g;

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

export class FilePeerInboxCollector {
  readonly #o: FilePeerInboxCollectorOptions;

  constructor(options: FilePeerInboxCollectorOptions) {
    this.#o = options;
  }

  /**
   * Records the hc core `sessionId` runs under in its inbox, creating the inbox when it has no
   * message yet. Returns a cause-and-action message when it could not.
   */
  markCore(sessionId: string, coreId: string): string | undefined {
    let path = this.#o.peersRoot;
    try {
      makeDirectoryDurable(path, dirname(path), PRIVATE_DIR_MODE);
      let problem: string | undefined;
      const root = this.#confinedRoot((message) => (problem = message));
      if (root === undefined) return problem;
      path = join(root, basename(this.#o.store.peerInbox(sessionId)));
      makeDirectoryDurable(path, root, PRIVATE_DIR_MODE);
      if (lstatSync(path).isSymbolicLink()) return undefined; // The sweep reports it.
      writeFileAtomically(join(path, PEER_CORE_FILE), JSON.stringify({ version: 1, coreId }));
      return undefined;
    } catch (error) {
      // The temporary file's name is random; without it a lasting problem reads the same each time.
      const cause = describe(error).replace(TEMPORARY_ID, "");
      return `Marking peer inbox ${path} with its hc core failed (${cause}), so pelegate removes any older mark and a cleanup that does not list this session keeps the inbox for mailbox.retentionMs after its last write. If ${PEER_CORE_FILE} is still there, removing it failed too and the inbox may go after peers.deadInboxGraceMs: delete that file by hand. Fix its permissions or free disk space.`;
    }
  }

  /**
   * Removes the core recorded in `sessionId`'s inbox, without creating an inbox. Returns a
   * cause-and-action message when it could not.
   */
  unmarkCore(sessionId: string): string | undefined {
    let problem: string | undefined;
    const root = this.#confinedRoot((message) => (problem = message));
    if (root === undefined) return problem;
    const path = join(root, basename(this.#o.store.peerInbox(sessionId)));
    try {
      if (lstatSync(path).isSymbolicLink()) return undefined; // The sweep reports it.
      rmSync(join(path, PEER_CORE_FILE), { force: true });
      return undefined;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      return `Removing the hc core mark from peer inbox ${path} failed (${describe(error)}), so another hc core on this data directory may remove the inbox early; delete ${PEER_CORE_FILE} there by hand.`;
    }
  }

  collect(input: PeerGcInput): PeerGcReport {
    const sweep = this.collectBatches(input);
    for (;;) {
      const step = sweep.next();
      if (step.done) return step.value;
    }
  }

  /**
   * `collect` in steps: it yields before every inbox after the first, holding nothing, so the
   * caller can give the event loop a turn between inboxes, whether or not one needed anything
   * removed (checking it costs file calls too). One inbox is the unit, as one removal is in
   * `MailboxStore.collectBatches`: a few inboxes together would block for longer than the bar.
   * The returned report is the same as `collect`'s.
   */
  *collectBatches(input: PeerGcInput): Generator<void, PeerGcReport, void> {
    const report: PeerGcReport = { removedInboxes: [], removedMessages: 0, issues: [] };
    const issueLimit = this.#o.settings().mailbox.issueLimit;
    const issue = (message: string) => {
      if (report.issues.length < issueLimit) report.issues.push(message);
    };
    const root = this.#confinedRoot(issue);
    if (root === undefined) return report;

    let names: string[];
    try {
      names = readdirSync(root);
    } catch (error) {
      if (!isNotFound(error))
        issue(`Peer inbox root ${root} is unreadable (${describe(error)}); fix its permissions.`);
      return report;
    }
    let first = true;
    for (const name of names) {
      if (!first) yield; // every entry costs file calls, even one that is skipped
      first = false;
      const path = join(root, name);
      try {
        const info = lstatSync(path);
        if (info.isSymbolicLink()) {
          issue(
            `${path} is a symbolic link in the peer inbox root, so cleanup refused to touch it; check where it points and delete the link by hand.`,
          );
          continue;
        }
        // Temporary files and other debris are the store's sweep, not ours.
        if (!info.isDirectory()) continue;
        if (realpathSync(path) !== path) {
          issue(
            `${path} resolves outside the peer inbox root ${root}, so cleanup refused to touch it; remove it by hand after checking it.`,
          );
          continue;
        }
        if (input.liveSessionIds.has(name)) this.#trimLive(name, input, report, issue);
        else this.#removeDead(name, path, input, report);
      } catch (error) {
        if (!isNotFound(error))
          issue(
            `Cleaning peer inbox ${path} failed (${describe(error)}); fix or remove the inbox by hand.`,
          );
      }
    }
    return report;
  }

  /** The peers root's realpath, or undefined (with an issue) when it is not safely confined. */
  #confinedRoot(issue: (message: string) => void): string | undefined {
    let rootInfo;
    try {
      rootInfo = lstatSync(this.#o.peersRoot);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      issue(
        `Peer inbox root ${this.#o.peersRoot} is unreadable (${describe(error)}); fix its permissions.`,
      );
      return undefined;
    }
    let root: string;
    let data: string;
    try {
      root = realpathSync(this.#o.peersRoot);
      data = realpathSync(this.#o.dataRoot);
    } catch (error) {
      issue(
        `Peer inbox root ${this.#o.peersRoot} could not be resolved (${describe(error)}); fix the pelegate data directory.`,
      );
      return undefined;
    }
    if (rootInfo.isSymbolicLink() || !inside(data, root)) {
      issue(
        `Peer inbox root ${this.#o.peersRoot} resolves to ${root}, which is a link or lies outside the pelegate data directory ${data}, so peer cleanup did nothing; replace it with a plain directory.`,
      );
      return undefined;
    }
    return root;
  }

  /** The newest timestamp (epoch ms) still trusted: the wall clock plus the future tolerance. */
  #latest(): number {
    const now = (this.#o.wallClock ?? Date.now)();
    return now + this.#o.settings().peers.futureTimestampToleranceMs;
  }

  #trimLive(
    sessionId: string,
    input: PeerGcInput,
    report: PeerGcReport,
    issue: (message: string) => void,
  ): void {
    const { store } = this.#o;
    const inbox = store.peerInbox(sessionId);
    let records;
    try {
      records = store.list(inbox, [peerMessage.name]);
    } catch (error) {
      issue(
        `Peer inbox ${inbox} has an unreadable message (${describe(error)}); delete that file to let cleanup continue.`,
      );
      return;
    }
    const latest = this.#latest();
    for (const { record } of records) {
      if (record.createdAt >= input.olderThan && record.createdAt <= latest) continue;
      if (!store.isProcessed(inbox, "peer", record.id)) continue;
      store.delete(inbox, peerMessage.name, record.id);
      report.removedMessages += 1;
    }
  }

  #removeDead(sessionId: string, path: string, input: PeerGcInput, report: PeerGcReport): void {
    const paths = [path, join(path, peerMessage.storage.directory)];
    const dead = () =>
      newestMtime(paths, this.#latest()) <
      (this.#coreOf(path) === input.coreId
        ? input.deadBefore
        : Math.min(input.deadBefore, input.olderThan));
    if (!dead()) return;
    // Re-checked under the inbox's sequence locks: a sender that appended after the check above
    // (the peer re-registered) makes the inbox newer, and it is kept; so is an inbox whose lock is
    // busy, and one its session marked for another core meanwhile.
    const removed = this.#o.store.remove(this.#o.store.peerInbox(sessionId), dead);
    if (removed) report.removedInboxes.push(sessionId);
  }

  /** The core id recorded in the inbox; undefined when there is none or it cannot be read. */
  #coreOf(path: string): string | undefined {
    try {
      const { bytes } = readBoundedRegularFile(
        join(path, PEER_CORE_FILE),
        this.#o.settings().peers.recordMaxBytes,
      );
      const value = JSON.parse(bytes.toString("utf8")) as { coreId?: unknown } | null;
      return typeof value?.coreId === "string" ? value.coreId : undefined;
    } catch {
      return undefined; // Unknown keeps the inbox longer, never shorter.
    }
  }
}

/** Newest mtime (epoch ms) of the existing paths at or before `latest`, read without following links. */
function newestMtime(paths: readonly string[], latest: number): number {
  let newest = 0;
  for (const path of paths) {
    try {
      const mtime = lstatSync(path).mtimeMs;
      if (mtime <= latest) newest = Math.max(newest, mtime);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  return newest;
}
