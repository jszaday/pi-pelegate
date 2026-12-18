// Resolves this host's identifier for the mailbox change journal (design-mailbox-journal.md,
// section 12.4). The journal names its per-host directory by it. Two hosts wrongly sharing one
// identifier is the dangerous failure (a live process on the other host can be declared dead), a
// host getting a new one is cheap, so every doubtful case is "unavailable" with a cause and an
// action, never a guess and never an overwrite.
//
// Decisions:
// - Source order: `PELEGATE_HOST_ID` (validated, never falls back to the file), else a per-host
//   state file under the XDG state directory, created once.
// - The file is keyed by a hash of the hostname and records the hostname, so a file copied under
//   another host's name is detected instead of adopted.
// - Creation is exclusive-create of a temporary name, fsync, then link(2) to the final name:
//   readers never see a partial file, and exactly one racer wins (EEXIST: read the winner's).
// - A temporary file left by a crash between its creation and its unlink is never read (only the final
//   name is) and is harmless; it needs no sweep.
// - The fsyncs (file, then directory) are durability calls that no unit test can pin.
// - Known limit: two hosts with the same hostname sharing one home share one identifier. Hosts
//   that share a hostname (containers given a fixed name, machines sharing an NFS home with the same
//   hostname) must each set PELEGATE_HOST_ID to a distinct value, or they share one state file and
//   one id. It is an environment variable only; there is no settings entry for it.
// - The identifier rule (length, characters) is defined once in journal/format.ts.
// - Environment and home arrive as arguments; this module never reads `process.env`.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { HOST_ID_RULE, isHostId } from "../journal/format.ts";
import type { Env } from "../ports/runtime.ts";

/** The override variable; an operator-pinned identifier, e.g. for a fleet. */
export const HOST_ID_ENV = "PELEGATE_HOST_ID";
const GENERATED_ID_RE = /^[0-9a-f]{32}$/; // pelegate-protocol: shape of a generated identifier (16 bytes as hex)

const ID_BYTES = 16; // pelegate-protocol: 128 random bits per generated identifier
const HASH_PREFIX_CHARS = 16; // pelegate-protocol: changing it orphans every existing host state file
const FILE_PREFIX = "host-"; // pelegate-protocol: host state file name prefix
const FILE_SUFFIX = ".json"; // pelegate-protocol: host state file name suffix
const STATE_SUBDIR = "pelegate"; // pelegate-protocol: directory under the XDG state home
const DEFAULT_STATE_PARTS = [".local", "state"]; // pelegate-protocol: XDG default state home, relative to home
const PRIVATE_DIR_MODE = 0o700; // pelegate-protocol: owner-only permission bits for the state directory
const PRIVATE_FILE_MODE = 0o600; // pelegate-protocol: owner-only permission bits for the state file
const TEMP_SUFFIX_BYTES = 6; // pelegate-protocol: random bytes making a temporary name unique

export type HostIdentityResult =
  | { ok: true; hostId: string; source: "env" | "file" | "created" | "raced" }
  | { ok: false; cause: string; message: string };

/** Test seam: runs after the temporary file is durable and before it is linked into place. */
export interface HostIdentityOptions {
  beforeLink?: () => void;
}

const WRITABLE_ACTION = `make the state directory writable or set ${HOST_ID_ENV}`;

function unavailable(cause: string, action: string): HostIdentityResult {
  return { ok: false, cause, message: `journal host identifier unavailable (${cause}); ${action}` };
}

function errno(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown };
  return typeof e.code === "string" ? e.code : String(e.message ?? error);
}

type ReadOutcome =
  | { kind: "ok"; hostId: string }
  | { kind: "missing" }
  | { kind: "bad"; result: HostIdentityResult };

/** Reads and validates the state file; anything but a valid file for this hostname is "bad". */
function readStateFile(file: string, hostname: string): ReadOutcome {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { kind: "missing" };
    return {
      kind: "bad",
      result: unavailable(`state file unreadable (${errno(error)})`, WRITABLE_ACTION),
    };
  }
  const removeAction = `remove ${file} or set ${HOST_ID_ENV}`;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "bad", result: unavailable("state file malformed: not JSON", removeAction) };
  }
  const record = value as Record<string, unknown> | null;
  const keys = typeof record === "object" && record !== null ? Object.keys(record).sort() : [];
  if (
    record === null ||
    typeof record !== "object" ||
    keys.join(",") !== "hostId,hostname" ||
    typeof record.hostId !== "string" ||
    !GENERATED_ID_RE.test(record.hostId) ||
    typeof record.hostname !== "string"
  )
    return {
      kind: "bad",
      result: unavailable("state file malformed: unexpected fields or identifier", removeAction),
    };
  if (record.hostname !== hostname)
    return { kind: "bad", result: unavailable("state file hostname mismatch", removeAction) };
  return { kind: "ok", hostId: record.hostId };
}

// Deliberate copy of backend/hc-endpoint.ts's state-home rule (adapters may not import backend), plus
// the requirement that XDG_STATE_HOME be absolute, per the XDG spec.
function stateDirectory(env: Env, home: string): string {
  const xdg = env.XDG_STATE_HOME;
  const base =
    xdg !== undefined && xdg !== "" && isAbsolute(xdg) ? xdg : join(home, ...DEFAULT_STATE_PARTS);
  return join(base, STATE_SUBDIR);
}

/** Makes the link durable; mirrors store/fs-atomic.ts (no-op on Windows, errors propagate). */
function fsyncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Creates the file for the first time; a lost race reads the winner's file instead. */
function createStateFile(
  dir: string,
  file: string,
  hostname: string,
  options: HostIdentityOptions,
): HostIdentityResult {
  const hostId = randomBytes(ID_BYTES).toString("hex");
  // `.host-<hash>.<pid>.<random>.tmp`: a leftover can be attributed to a process by a later sweep.
  const stem = basename(file, FILE_SUFFIX);
  const temp = join(
    dir,
    `.${stem}.${process.pid}.${randomBytes(TEMP_SUFFIX_BYTES).toString("hex")}.tmp`,
  );
  let created = false;
  try {
    const fd = openSync(temp, "wx", PRIVATE_FILE_MODE);
    created = true;
    try {
      writeSync(fd, JSON.stringify({ hostId, hostname }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      options.beforeLink?.();
      linkSync(temp, file);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST")
        return unavailable(`state file cannot be published (${errno(error)})`, WRITABLE_ACTION);
      const winner = readStateFile(file, hostname);
      if (winner.kind === "ok") return { ok: true, hostId: winner.hostId, source: "raced" };
      if (winner.kind === "bad") return winner.result;
      return unavailable(
        "state file vanished during creation",
        `remove ${file} or set ${HOST_ID_ENV}`,
      );
    }
    try {
      fsyncDirectory(dir);
    } catch (error) {
      return unavailable(`state directory cannot be synced (${errno(error)})`, WRITABLE_ACTION);
    }
    return { ok: true, hostId, source: "created" };
  } catch (error) {
    return unavailable(`state file cannot be created (${errno(error)})`, WRITABLE_ACTION);
  } finally {
    if (created) {
      try {
        unlinkSync(temp);
      } catch {
        // already gone; nothing else names this temporary file
      }
    }
  }
}

/**
 * This host's journal identifier. Never throws for the cases it names: an invalid override, an
 * unreadable or foreign state file, an uncreatable directory or file all return `ok: false` with
 * a cause, an action and the message to show.
 */
export function resolveHostIdentity(
  env: Env,
  hostname: string,
  home: string,
  options: HostIdentityOptions = {},
): HostIdentityResult {
  const override = env[HOST_ID_ENV];
  if (override !== undefined) {
    if (isHostId(override)) return { ok: true, hostId: override, source: "env" };
    return unavailable(
      `${HOST_ID_ENV} is invalid`,
      `set ${HOST_ID_ENV} to a value that ${HOST_ID_RULE}`,
    );
  }
  const dir = stateDirectory(env, home);
  const digest = createHash("sha256").update(hostname).digest("hex").slice(0, HASH_PREFIX_CHARS);
  const file = join(dir, `${FILE_PREFIX}${digest}${FILE_SUFFIX}`);

  const existing = readStateFile(file, hostname);
  if (existing.kind === "ok") return { ok: true, hostId: existing.hostId, source: "file" };
  if (existing.kind === "bad") return existing.result;

  try {
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch (error) {
    return unavailable(`state directory cannot be created (${errno(error)})`, WRITABLE_ACTION);
  }
  return createStateFile(dir, file, hostname, options);
}
