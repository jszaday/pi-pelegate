// Dropped notices from real writer processes (#271, #315; ported from the shadow's tests by #320):
// `dropRun` starts the owner side, spawns a writer child of this build that loses notices in one of
// three ways, and returns what the owner made of it. Its tests are split over
// journal-owner-drops.test.ts and journal-owner-processes.test.ts (#350), since each spawns a
// process and a file of them all came close to its per-file timeout on a slow runner.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type test from "node:test";
import { HOST } from "./journal-series-fixtures.ts";
import { judged, ownerSide } from "./journal-owner-world.ts";
import { waitFor } from "./wait.ts";

/** More owner time than a drop or agreement run spends: about ten reconcile intervals at most. */
export const OWNER_HEAD_START_MS = 1_200_000;
const DROP_CHILD = new URL("./journal-drop-child.fixture.ts", import.meta.url).pathname;

export async function dropRun(
  t: test.TestContext,
  mode: "overflow-close" | "failing-close" | "kill",
  hostId = HOST,
) {
  // The owner's clock starts behind the real time by more than the owner time it runs before the
  // burst, then catches up with it: the child's registry times stay fresh on the owner's clock, so
  // its series is never skipped as quiet and its closed record is read.
  // pelegate-real-time: an offset behind real time for the owner clock, not an elapsed-time assertion
  const s = await ownerSide(t, {}, { startTime: Date.now() - OWNER_HEAD_START_MS });
  const proc = spawn(
    process.execPath,
    [DROP_CHILD, s.w.dir, s.w.identity.scopeId, s.w.identity.sessionId, hostId, mode],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(() => proc.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  proc.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    proc.on("exit", (_code, signal) => resolve(signal)),
  );
  await waitFor(() => stdout.includes("ready\n") || proc.exitCode !== null, {
    what: () => `the drop child's ready line; so far: ${stdout} ${stderr}`,
  });
  assert.ok(stdout.includes("ready\n"), `child exited before ready: ${stdout} ${stderr}`);
  // The owner sees the child's new series and its first mailbox, and the scan that reason starts,
  // before the burst: what follows is judged by counted scans only.
  for (let i = 0; i < 2; i++) await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  // pelegate-real-time: the owner's fake clock starts OWNER_HEAD_START_MS behind; a stall only widens the gap
  assert.ok(s.w.clock.now() < Date.now(), "the owner is still behind the real time");
  const before = s.side.journalAlerts!.stats();
  assert.deepEqual(
    { unannounced: before.unannounced, unattributed: before.unattributed },
    { unannounced: 0, unattributed: 0 },
    "the child's announced first write is explained",
  );
  proc.stdin.end("go\n");
  const signal = await exited;
  const line = stdout.trim().split("\n").pop() ?? "";
  assert.ok(line.startsWith("{"), `child output: ${stdout} ${stderr}`);
  const child = JSON.parse(line) as {
    mailboxes: string[];
    stats: { written: number; dropped: number };
  };
  // The owner catches up with the real time the child took, then runs past a reconcile scan and
  // the wait before a change no notice explained is judged.
  // pelegate-real-time: catches the owner clock up with the real time the child took
  await s.tick(Math.max(0, Date.now() - s.w.clock.now()));
  for (let i = 0; i < 3; i++) await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  const stats = s.side.journalAlerts!.stats();
  const alerts = s.w.notifier.alerts.filter((a) => /does not announce/.test(a.text));
  return { child, signal, stats, alerts };
}
