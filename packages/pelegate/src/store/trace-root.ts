// What a composition root needs to record (docs/design-trace.md, sections 3 to 5): the decision whether
// this process records, and its recorder.
//
// - Off returns undefined before anything is touched: no recorder, timer, file, directory or host
//   identity. The root then gives its services NO_TRACE and its hc client no sink.
// - A child follows its owner: only the trace section of the settings in its bootstrap record counts.
//   A record that is missing, invalid or of another run means off, whatever the child's own settings say.
// - Nothing is thrown. A host or boot that cannot be named is left out of the head, and the export then
//   lines the process up by wall clock.

import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { KINDS } from "../kinds/registry.ts";
import type { Clock, Logger } from "../ports/runtime.ts";
import type { TraceHeadRecord } from "../ports/trace.ts";
import { settingsFromSnapshot } from "../settings/resolve.ts";
import type { Settings } from "../settings/schema.ts";
import { readLinuxBirth } from "./lock.ts";
import { FileMailboxStore } from "./mailbox.ts";
import { TraceRecorder } from "./trace-recorder.ts";

const US_PER_MS = 1000; // pelegate-protocol: microseconds in a millisecond
const MS_PER_SECOND = 1000; // pelegate-protocol: milliseconds in a second
const NS_PER_US = 1000n; // pelegate-protocol: nanoseconds in a microsecond

/** The two clocks of the process that `Clock` does not have; a test replaces them. */
export interface TraceClock {
  /** The system's monotonic clock in whole microseconds. */
  monotonicUs(): number;
  /** How long this process has run. */
  uptimeMs(): number;
}

const systemClock: TraceClock = {
  monotonicUs: () => Number(process.hrtime.bigint() / NS_PER_US),
  uptimeMs: () => process.uptime() * MS_PER_SECOND,
};

export interface OpenTraceOptions extends Pick<
  TraceHeadRecord,
  "role" | "run" | "depth" | "terminal"
> {
  dataRoot: string;
  settings: () => Settings;
  clock: Clock;
  /** Leave it out where the error output can reach a model. */
  logger?: Logger;
  /** The host identity of the project; asked only when this process records. */
  hostId: () => string | undefined;
  traceClock?: TraceClock;
}

/** The SHA-256 of an identity, or undefined when there is none or it cannot be read. */
function hashOf(identity: () => string | undefined): string | undefined {
  try {
    const id = identity();
    return id === undefined ? undefined : createHash("sha256").update(id).digest("hex");
  } catch {
    return undefined;
  }
}

/** The boot id where the system has one, as the process locks read it. */
const bootId = (): string | undefined =>
  process.platform === "linux" ? readLinuxBirth(process.pid)?.bootId : undefined;

/** The recorder of this process, or undefined when `trace.enabled` is off. The root closes it. */
export function openTrace(options: OpenTraceOptions): TraceRecorder | undefined {
  const { dataRoot, settings, clock, logger, role, run, depth, terminal } = options;
  if (!settings().trace.enabled) return undefined;
  const { monotonicUs, uptimeMs } = options.traceClock ?? systemClock;
  const uptime = uptimeMs();
  return new TraceRecorder({
    dataRoot,
    process: {
      role,
      startMs: Math.round(clock.now() - uptime),
      startUs: Math.max(0, Math.round(monotonicUs() - uptime * US_PER_MS)),
      pid: process.pid,
      process: randomUUID(),
      run,
      depth,
      terminal,
      hostHash: hashOf(options.hostId),
      bootHash: hashOf(bootId),
    },
    settings,
    clock,
    ...(logger ? { logger } : {}),
    monotonicUs,
  });
}

/**
 * The settings that a child records by: its owner's, from the bootstrap record of its own run.
 * Undefined, which means off, when there is no such record or it cannot be used; the child's startup
 * reports that itself.
 */
export function ownerTraceSettings(options: {
  dataRoot: string;
  /** The child's mailbox directory. */
  mailbox: string;
  runId: string;
  /** The child's own settings, for the size limit of the record only. */
  settings: Settings;
  clock: Clock;
}): Settings | undefined {
  const { dataRoot, mailbox, runId, settings, clock } = options;
  try {
    const bootstrap = new FileMailboxStore({
      mailboxRoot: join(dataRoot, "mailboxes"),
      peersRoot: join(dataRoot, "peers"),
      locksDir: join(dataRoot, "locks"),
      kinds: KINDS,
      settings: () => settings,
      clock,
    }).readBootstrap(mailbox);
    if (bootstrap?.runId !== runId) return undefined;
    const snapshot = settingsFromSnapshot(bootstrap.settings);
    return snapshot.issues.length === 0 ? snapshot.settings : undefined;
  } catch {
    return undefined;
  }
}
