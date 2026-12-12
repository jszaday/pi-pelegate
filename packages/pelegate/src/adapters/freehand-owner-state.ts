// The launcher's own state (docs/cli.md, "FreeHand as an owner"): a stable owner identity and the
// directory that holds its outbox and its `pelegate` shim.
//
// Scheme: `<dataRoot>/freehand-owner/<key>/`, where key is the SHA-256 of the real path of
// FREEHAND_HOME and the real path of the work directory (so two spellings of one folder share a
// state, and two folders do not). `state.json` (0600) holds the owner's session id, which is also
// its scope and peer id, and the FreeHand session id. A restarted launcher in the same FREEHAND_HOME
// and folder therefore comes back as the same owner and finds its children's results, queued
// notices and conversation; a different folder or home is a different owner. The key hashes
// environment-derived text, so it cannot name a path, and the directory must resolve to a direct
// child of the real `freehand-owner` root (a link there is refused). One launcher per state at a
// time: a lock directory refuses a second one with the holder's cause.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  PRIVATE_DIR_MODE,
  realpathAllowingMissing,
  writeFileAtomically,
} from "../store/fs-atomic.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../store/lock.ts";

const ROOT_DIR = "freehand-owner";

export interface OwnerState {
  /** The owner's session id: peer id, scope id and owner session id of its children. */
  ownerId: string;
  /** The FreeHand conversation to resume, once one was created. */
  freehandSession?: string;
}

export interface OwnerStateHandle {
  /** The state directory (0700): `outbox/`, `bin/` and `state.json` live in it. */
  dir: string;
  state: OwnerState;
  /** Records the FreeHand session id. Throws with cause and action when the file cannot be written. */
  saveSession(freehandSession: string): void;
  /** Releases the single-launcher lock. Idempotent. */
  release(): void;
}

export interface OpenOwnerStateInput {
  dataRoot: string;
  freehandHome: string;
  cwd: string;
  /** A fresh owner id, used only the first time. */
  newOwnerId(): string;
}

const failure = (what: string, action: string): Error => new Error(`${what} Action: ${action}`);

function parseState(raw: unknown): OwnerState | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { ownerId, freehandSession } = raw as Record<string, unknown>;
  if (typeof ownerId !== "string" || !/^[A-Za-z0-9._-]{8,128}$/.test(ownerId)) return undefined;
  if (freehandSession !== undefined && typeof freehandSession !== "string") return undefined;
  return { ownerId, ...(freehandSession !== undefined ? { freehandSession } : {}) };
}

/** The state directory for a FreeHand home and folder (real paths); not created. */
export function ownerStateDir(dataRoot: string, freehandHome: string, cwd: string): string {
  const key = createHash("sha256")
    .update(`${realpathAllowingMissing(freehandHome)}\0${realpathAllowingMissing(cwd)}`)
    .digest("hex");
  return join(realpathAllowingMissing(dataRoot), ROOT_DIR, key.slice(0, 32)); // pelegate-protocol: a 128-bit key is collision-free for directory names
}

export function openOwnerState(input: OpenOwnerStateInput): OwnerStateHandle {
  const dir = ownerStateDir(input.dataRoot, input.freehandHome, input.cwd);
  const root = join(realpathAllowingMissing(input.dataRoot), ROOT_DIR);
  try {
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    if (realpathSync(dir) !== dir || realpathSync(root) !== root)
      throw new Error(`${dir} resolves elsewhere`);
  } catch (error) {
    throw failure(
      `pelegate cannot use its FreeHand owner state at ${dir}: ${error instanceof Error ? error.message : String(error)}.`,
      `check that the data root (${input.dataRoot}) is writable and that ${root} is a plain directory, not a link; set PELEGATE_DATA_DIR to move it.`,
    );
  }
  let release: () => void;
  try {
    release = claimProcessLock(join(dir, "lock"), { name: "FreeHand owner launcher" });
  } catch (error) {
    if (error instanceof ProcessLockOccupiedError)
      throw failure(
        "another `pelegate freehand` already runs for this FreeHand home and folder, and they share one owner identity.",
        "use that one, stop it first, or start this one from another folder or with another FREEHAND_HOME.",
      );
    throw failure(
      `pelegate cannot take the launcher lock in ${dir}: ${error instanceof Error ? error.message : String(error)}.`,
      `remove ${join(dir, "lock")} if no \`pelegate freehand\` runs for this folder, then start again.`,
    );
  }
  try {
    const path = join(dir, "state.json");
    let state: OwnerState | undefined;
    let text: string | undefined;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw failure(
          `pelegate cannot read ${path}: ${error instanceof Error ? error.message : String(error)}.`,
          "fix the file's permissions; deleting it creates a new owner identity and strands the children of this one.",
        );
    }
    if (text !== undefined) {
      try {
        state = parseState(JSON.parse(text));
      } catch {
        state = undefined;
      }
      if (state === undefined)
        throw failure(
          `${path} is not a valid FreeHand owner state.`,
          "restore it, or delete it to start with a new owner identity (children started under the old one are then stranded; list them with list_agents from a pi or Claude owner of that id).",
        );
    }
    const write = (next: OwnerState) => {
      try {
        writeFileAtomically(path, `${JSON.stringify(next)}\n`);
      } catch (error) {
        throw failure(
          `pelegate cannot write ${path}: ${error instanceof Error ? error.message : String(error)}.`,
          "check that the directory is writable and has space; the owner identity is not saved until then.",
        );
      }
    };
    state ??= { ownerId: input.newOwnerId() };
    if (text === undefined) write(state);
    const handle: OwnerStateHandle = {
      dir,
      state,
      saveSession(freehandSession) {
        handle.state = { ownerId: handle.state.ownerId, freehandSession };
        write(handle.state);
      },
      release() {
        release();
        release = () => {};
      },
    };
    return handle;
  } catch (error) {
    release();
    throw error;
  }
}
