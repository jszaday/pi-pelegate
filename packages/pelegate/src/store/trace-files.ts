// Where the trace files live and how private their directories are (docs/design-trace.md, sections 3
// and 5). Shared by the recorder, the reading of files, the sweep and the keeping of windows.
//
// No error thrown here holds a path: the recorder turns it into a warning.

import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { join } from "node:path";
import { UUID_BODY } from "../kinds/patterns.ts";
import { PRIVATE_DIR_MODE } from "./fs-atomic.ts";

const PERMISSION_BITS = 0o7777; // pelegate-protocol: the permission bits of a file mode

export function traceDirectories(dataRoot: string): { root: string; live: string; kept: string } {
  const root = join(dataRoot, "trace");
  return { root, live: join(root, "live"), kept: join(root, "kept") };
}

/** The manifest of a kept window. */
export const TRACE_MANIFEST_NAME = "manifest.json";

const TEMPORARY = new RegExp(`^\\.tmp-${UUID_BODY}$`);

/** The directory under `kept` in which a window is put together before it gets its final name. */
export const traceTemporaryName = (id: string): string => `.tmp-${id}`;

export const isTraceTemporaryName = (name: string): boolean => TEMPORARY.test(name);

/** Undefined where the system has no user ids. */
export const ownUid = (): number | undefined => process.getuid?.();

const refused = (code: string, cause: string): Error =>
  Object.assign(
    new Error(`A trace directory ${cause}; replace it with a directory that only you can read`),
    { code },
  );

function ensurePrivateDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: PRIVATE_DIR_MODE });
    chmodSync(path, PRIVATE_DIR_MODE); // the umask may have taken bits away
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // Refuses a symbolic link, and the mode is changed on the directory that was checked.
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    const uid = ownUid();
    if (uid !== undefined && info.uid !== uid) throw refused("EPERM", "belongs to another user");
    if ((info.mode & PERMISSION_BITS) !== PRIVATE_DIR_MODE) fchmodSync(fd, PRIVATE_DIR_MODE);
  } finally {
    closeSync(fd);
  }
}

/**
 * Creates `trace`, `live` and `kept` under the data root, or corrects their mode. Throws when one of
 * them cannot be a private directory of this user, such as when it is a symbolic link.
 */
export function ensureTraceDirectories(dataRoot: string): void {
  mkdirSync(dataRoot, { recursive: true, mode: PRIVATE_DIR_MODE });
  const { root, live, kept } = traceDirectories(dataRoot);
  for (const path of [root, live, kept]) ensurePrivateDirectory(path);
}
