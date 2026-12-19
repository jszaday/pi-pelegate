// A temp directory under a short base, for tests whose paths end in an hc socket. The socket path plus its
// `.holder.<8hex>.sock` sibling must stay under the Unix socket limit (hc-endpoint's checkLength), and a
// default macOS TMPDIR (/var/folders/xx/.../T, about 50 characters before the test's own directories)
// leaves too little room. Tests of the length error itself keep a deliberately long root instead (#324).

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface After {
  after(fn: () => void): void;
}

const SHORT_BASE = "/tmp";

/**
 * Creates `<short base>/<prefix>XXXXXX` and removes it when the test ends. The base is `/tmp` resolved to a
 * real path (`/private/tmp` on macOS, so the PELEGATE_TEST socket guard compares like with like), and
 * `os.tmpdir()` when `/tmp` is absent. Keep `prefix` to a few characters.
 */
export function shortRoot(t: After, prefix = "pg-"): string {
  let base: string;
  try {
    base = realpathSync(SHORT_BASE);
  } catch {
    base = tmpdir();
  }
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Points `os.tmpdir()` at a fresh short root until the test ends, for code that derives its own temp base
 * from it. Restores the previous TMPDIR afterwards.
 */
export function useShortTmpdir(t: After, prefix = "pg-"): string {
  const dir = shortRoot(t, prefix);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  return dir;
}
