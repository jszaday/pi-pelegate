// Shared setup for tests that read the change journal: a ready journal marker, series written with
// the real SeriesWriter, hand-made notices and presence records.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { encodeNotice, type Notice } from "../../src/journal/notice.ts";
import { SeriesWriter } from "../../src/journal/writer.ts";
import { LIMITS } from "./journal-fixtures.ts";

export const EPOCH = "0123456789abcdef0123456789abcdef";
export const HOST = "host-a";

/**
 * Platforms where an append to a series wakes a same-host follower before its poll, which the tests
 * assert only there (docs/design-mailbox-journal.md section 5.4). FSEvents on macOS reports changes
 * to a directory's entries but not appends to a file held open, so there an append is read at the
 * caller's poll; a new series and a rotation wake early on both. Linux only by choice: #329 tracks
 * an early wake for appends on macOS.
 */
export const APPEND_WAKES_EARLY: readonly NodeJS.Platform[] = ["linux"];
export const appendWakesEarly = APPEND_WAKES_EARLY.includes(process.platform);

/** A fresh journal directory under the test temp root, removed after the test. */
export function journalDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-journal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "journal");
}

/** The journal's marker, as the migration leaves it. */
export function writeMarker(dir: string, epoch = EPOCH, state = "ready"): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "format.json"),
    JSON.stringify({ major: 1, minor: 0, state, epoch, runId: "run-1", hostId: HOST }),
  );
}

/** Opens a series of `host` in `epoch` with the small test limits. */
export function openSeries(dir: string, series: string, epoch = EPOCH, host = HOST): SeriesWriter {
  return SeriesWriter.open({
    dir: join(dir, epoch, host, series),
    epoch,
    host,
    series,
    limits: LIMITS,
  });
}

/** The mailbox directory name numbered `n`. */
export const mailboxName = (n: number): string => n.toString(16).padStart(32, "0");

/** The body of a record notice for `mailbox`. */
export function notice(mailbox: string, over: Partial<Notice> = {}): Record<string, unknown> {
  return encodeNotice({ kind: "record", mailbox, recordKind: "result", seq: 1, at: 1, ...over });
}

/**
 * A presence record the way a live writer refreshes it. `runId` and `pid` name the writer whose
 * series lock proves it dead or alive (#291); `seriesField` overrides the series the record names.
 */
export function writeRegistry(
  dir: string,
  series: string,
  fields: {
    refreshedAt: number;
    dropped: number;
    state?: string;
    runId?: string;
    pid?: number;
    seriesField?: string;
  },
  host = HOST,
): void {
  const registry = join(dir, "registry", host);
  mkdirSync(registry, { recursive: true });
  writeFileSync(
    join(registry, `${series}.json`),
    JSON.stringify({
      series: fields.seriesField ?? series,
      hostId: host,
      hostname: "box",
      runId: fields.runId ?? "run-1",
      pid: fields.pid ?? 1,
      version: "0.4.0",
      refreshedAt: fields.refreshedAt,
      stats: {
        written: 1,
        dropped: fields.dropped,
        failures: 0,
        rotations: 0,
        state: fields.state ?? "ok",
      },
    }),
  );
}
