// The file between a Claude Code owner's MCP server and `pelegate status-line` (#79); its content is
// kinds/owner-view.ts. One file under `<dataRoot>/owner-view/`, so that a reader makes the same few
// file calls however many agents there are, which matters on a network file system.
//
// Decisions:
// - It is named by the hc terminal, which survives `/clear` (the server keeps the session id it was
//   started with, Claude Code then passes a new one), and by the session id outside hc. The terminal
//   comes from the environment that server and command inherit from the same Claude Code, so the
//   command needs no settings. The host is part of the name: terminal ids and socket paths repeat
//   between machines that share a data root.
// - The first live owner of a terminal keeps the file. A Claude Code started inside a tool call of
//   another shares its terminal, and would otherwise replace the outer session's line. Accepted limit:
//   once the outer one has no agent and so no file, the inner one takes the place.
// - It is written only when what the line shows changes, at most every `ui.statusLineWriteMs`, and
//   not before there is an agent. It is removed when there is none left, when the server closes and
//   when it could not be brought up to date.
// - A killed server leaves its file, and its process id can be given to another process. So a live
//   owner also sets the file's modification time every `ui.statusLineRefreshMs`, and a file that
//   missed STALE_AFTER of those is dead to the reader and to the next owner. The interval is in the
//   file, because the command loads no settings. The time is this machine's, set explicitly: a file
//   server's clock can differ, and writer and reader are always on one machine (the host in the name).
//   Accepted limit: after a sleep of the machine the line can be empty for up to one interval.
// - The calls are asynchronous and one at a time, so a network file system that hangs does not stop
//   the server; what changed meanwhile is written next, newest state only. No fsync: after a crash of
//   the machine the file is worthless anyway, and the rename alone keeps a reader from half a file.
// TODO(#78): a dead file of a terminal that never returns stays. Current behavior: nothing collects it.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseOwnerView, type OwnerView, type OwnerViewAgent } from "../kinds/owner-view.ts";
import type { Clock, Env, Logger, TimerHandle } from "../ports/runtime.ts";
import type { StatusTracker } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";
import { isNotFound } from "../store/paths.ts";

const VIEW_ROOT = "owner-view";
const VIEW_MAX_BYTES = 1024 * 1024; // pelegate-protocol: file cap, above any number of agents one owner runs

const STALE_AFTER = 3; // pelegate-protocol: missed refreshes after which a file's owner counts as dead
const MS_PER_SECOND = 1000; // pelegate-protocol: unit conversion
const PRIVATE_FILE = 0o600; // pelegate-protocol: only the user reads the file
const PRIVATE_DIR = 0o700; // pelegate-protocol: only the user reads the directory

export interface OwnerViewPlace {
  dataRoot: string;
  host: string;
  env: Env;
  sessionId: string;
}

/** Where the owner of this terminal (outside hc: of this session) publishes its view. */
export function ownerViewPath({ dataRoot, host, env, sessionId }: OwnerViewPlace): string {
  const { HC_TERMINAL_ID: terminal, HC_TERMINAL_SOCKET: socket } = env;
  const key =
    terminal && socket ? ["terminal", host, socket, terminal] : ["session", host, sessionId];
  return join(
    dataRoot,
    VIEW_ROOT,
    `${createHash("sha256").update(JSON.stringify(key)).digest("hex")}.json`,
  );
}

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type ViewFiles = Pick<
  typeof fsPromises,
  "open" | "mkdir" | "writeFile" | "utimes" | "rename" | "unlink"
>;

/** The view in the file at `path` and whether its owner still keeps it; undefined without a view. */
async function look(
  path: string,
  now: number,
  files: ViewFiles,
): Promise<{ view: OwnerView; live: boolean } | undefined> {
  let handle: fsPromises.FileHandle;
  try {
    handle = await files.open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > VIEW_MAX_BYTES)
      throw new Error(`"${path}" is not a regular file of at most ${VIEW_MAX_BYTES} bytes`);
    const view = parseOwnerView(await handle.readFile("utf8"));
    if (view === undefined) return undefined;
    // In either direction: the machine's clock may have been set back since the file was left.
    const fresh = Math.abs(now - stat.mtimeMs) <= view.refreshMs * STALE_AFTER;
    return { view, live: fresh && processRuns(view.pid) };
  } finally {
    await handle.close();
  }
}

/** The view at `path` while its owner keeps it; undefined when there is none. Throws when unreadable. */
export async function readOwnerView(path: string, now: number): Promise<OwnerView | undefined> {
  const found = await look(path, now, fsPromises);
  return found?.live ? found.view : undefined;
}

export interface OwnerViewPublisherDeps {
  path: string;
  status: Pick<StatusTracker, "snapshot" | "status" | "onChange">;
  settings: Pick<Settings, "ui" | "runtime">;
  clock: Clock;
  logger: Logger;
  pid?: number;
  files?: ViewFiles;
}

/** Keeps the file at `path` equal to the tracker's view of this owner's own children. */
export function publishOwnerView(deps: OwnerViewPublisherDeps): { close(): Promise<void> } {
  const { path, status, clock, logger, pid = process.pid, files = fsPromises } = deps;
  const { statusLineMaxAgents: maxAgents, statusLineWriteMs: writeMs } = deps.settings.ui;
  // Calls are at least `writeMs` apart, so the file is never refreshed more often than that.
  const refreshMs = Math.max(deps.settings.ui.statusLineRefreshMs, writeMs);
  const temporary = join(dirname(path), `.${basename(path)}.${pid}.tmp`);
  /** What the file holds ("": no file); undefined after a failure. */
  let written: string | undefined = "";
  /** A save is under way, or ended less than `writeMs` ago. */
  let busy = false;
  let refreshDue = false;
  let saving: Promise<void> = Promise.resolve();
  let timer: TimerHandle | undefined;
  let failing = false;
  let closing: Promise<void> | undefined;

  /** The file's content now; "" for no file. */
  const content = (): string => {
    // The snapshot also has deeper descendants; `status` knows only this owner's own children.
    const agents = status
      .snapshot()
      .agents.flatMap(({ label, state, startedAt }): OwnerViewAgent[] => {
        const own = status.status(label);
        if (own === undefined) return [];
        const exited = own.lifecycle === "exited" && state !== "done";
        return [
          {
            label,
            state: exited ? "exited" : state,
            ...(startedAt === undefined ? {} : { startedAt }),
          },
        ];
      });
    if (agents.length === 0) return "";
    return JSON.stringify({ version: 1, pid, refreshMs, maxAgents, agents } satisfies OwnerView);
  };

  /** Dates `target` by this machine's clock. */
  const touch = (target: string) => {
    const seconds = clock.now() / MS_PER_SECOND;
    return files.utimes(target, seconds, seconds);
  };

  const replace = async (next: string): Promise<void> => {
    await files.mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIR });
    try {
      await files.writeFile(temporary, next, { mode: PRIVATE_FILE });
      await touch(temporary);
      await files.rename(temporary, path);
    } catch (error) {
      await files.unlink(temporary).catch(() => undefined);
      throw error;
    }
  };

  /** False when the file could not be brought up to date and has to be tried again. */
  const save = async (next: string): Promise<boolean> => {
    let mine = false;
    try {
      // Something that is not a view is replaced.
      const found = await look(path, clock.now(), files).catch(() => undefined);
      mine = found?.view.pid === pid;
      if (!mine && found?.live) return next === "";
      if (next === "") {
        if (mine) await files.unlink(path);
      } else if (mine && next === written) await touch(path);
      else await replace(next);
      failing = false;
      return true;
    } catch (error) {
      // No line is better than an old one. Where this fails too, the file's age ends it.
      if (mine) await files.unlink(path).catch(() => undefined);
      // Once per series of failures.
      if (!failing)
        logger.warn(
          `pelegate could not update the file its status line reads: ${error instanceof Error ? error.message : String(error)} Action: check that ${dirname(path)} is writable and has space; until then the status line can be empty (list_agents is not affected).`,
        );
      failing = true;
      return false;
    }
  };

  const update = (): void => {
    if (closing || busy) return;
    const next = content();
    if (next === written && !refreshDue) return;
    busy = true;
    refreshDue = false;
    timer?.cancel();
    saving = save(next).then((saved) => {
      written = saved ? next : undefined;
      if (closing) return;
      timer = clock.setTimeout(() => {
        busy = false;
        if (written)
          timer = clock.setTimeout(() => {
            refreshDue = true;
            update();
          }, refreshMs - writeMs);
        update();
      }, writeMs);
    });
  };
  const unsubscribe = status.onChange(update);

  /** Waits for a save under way, so that it cannot put the file back, and removes the file. */
  const finish = async (): Promise<void> => {
    unsubscribe();
    timer?.cancel();
    const limit = deps.settings.runtime.shutdownTimeoutMs;
    const waiting = new AbortController();
    const removed = saving.then(() => (written === "" ? true : save(""))).then(() => true);
    const done = await Promise.race([
      removed,
      clock.sleep(limit, waiting.signal).then(
        () => false,
        () => true,
      ),
    ]);
    waiting.abort();
    if (!done)
      logger.warn(
        `shutdown: the status line's file was not removed within runtime.shutdownTimeoutMs (${limit} ms); pelegate goes on without it, and the line ends when the file is too old. Action: check that the file system of ${dirname(path)} responds.`,
      );
  };
  return { close: () => (closing ??= finish()) };
}
