// Pure parsing of `/proc/<pid>/stat` (proc(5)): the process start time in clock ticks since boot,
// which together with the pid identifies one process across pid reuse. No fs access here, so it is
// unit-testable on any host.

const STAT_AFTER_COMM_SKIP = 2; // pelegate-protocol: length of ") " closing the comm field in /proc/<pid>/stat
const STAT_START_TICKS_INDEX = 19; // pelegate-protocol: starttime offset after comm in /proc/<pid>/stat (proc(5))
const STAT_MIN_FIELDS = 20; // pelegate-protocol: fields needed to reach starttime in /proc/<pid>/stat

// TODO(#167): share with readLinuxBirth in store/lock.ts
/** The start ticks of `pid` from raw `/proc/<pid>/stat` text; throws on anything malformed. */
export function parseStartTicks(stat: string, pid: number): string {
  const end = stat.lastIndexOf(") ");
  if (end < 0 || !stat.startsWith(`${pid} (`)) throw new Error("Invalid Linux process stat");
  const fields = stat
    .slice(end + STAT_AFTER_COMM_SKIP)
    .trim()
    .split(/\s+/);
  const startTicks = fields[STAT_START_TICKS_INDEX];
  if (fields.length < STAT_MIN_FIELDS || !startTicks || !/^(0|[1-9][0-9]*)$/.test(startTicks))
    throw new Error("Invalid Linux process start time");
  return startTicks;
}
