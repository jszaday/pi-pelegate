// The pi-bg scenario's steps (design section 7), run inside runSmoke's private core once the root
// pi is idle: the root delegates a worker, the worker adopts one leftover process and leaves another
// to be stopped (#58), then starts a pi-bg task that traps TERM and ends its turn, the owner's hand-back must read as not final and list the task, the root stops the
// worker, and the task must log a clean exit and leave no process behind.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LEFTOVER_NOTICE_TYPE } from "../../src/adapters/pi-bg-leftovers.ts";
import { SMOKE, SMOKE_BG } from "./config.ts";
import type { IsolatedEnv } from "./env.ts";
import { check, entryText, readJsonl, walk, type SessionEntry } from "./files.ts";
import type { Hc, HcTerminal } from "./hc.ts";
import { alive } from "./procs.ts";
import { BG_FINAL_PREFIX, LEFTOVERS_OK, loggedPids, NOT_FINAL } from "./script-bg.ts";

export interface BgContext {
  hc: Hc;
  iso: IsolatedEnv;
  rootAddress: string;
  log: (line: string) => void;
  mark: (name: string) => void;
  /** Lists the core's terminals and records their pids and environments. */
  snapshot: () => Promise<HcTerminal[]>;
  /** Command line of every process seen, by pid. */
  environs: ReadonlyMap<number, { env: Record<string, string>; cmd: string }>;
  logFile: string;
}

/** The root's session: the one that holds the scenario prompt as a user message. */
function findRootSession(agentDir: string): SessionEntry[] | undefined {
  for (const path of walk(join(agentDir, "sessions"), ".jsonl")) {
    const entries = readJsonl(path);
    if (entries.some((e) => e.message?.role === "user" && entryText(e) === SMOKE_BG.prompt))
      return entries;
  }
  return undefined;
}

const isFinal = (e: SessionEntry): boolean =>
  e.message?.role === "assistant" && entryText(e).startsWith(BG_FINAL_PREFIX);

export async function runBgScenario(ctx: BgContext): Promise<void> {
  const { hc, iso, log } = ctx;
  await hc.run(["send", ctx.rootAddress, SMOKE_BG.prompt]);
  const doneBy = Date.now() + SMOKE_BG.timeouts.scenarioMs;
  let entries: SessionEntry[] = [];
  for (;;) {
    await ctx.snapshot();
    entries = findRootSession(iso.dirs.agentDir) ?? [];
    const result = entries.find((e) => entryText(e).includes('kind="result"'));
    // Fail at once on a hand-back without the warning: the root would not stop the worker.
    if (result)
      check(
        entryText(result).includes(NOT_FINAL),
        `the worker's hand-back lacks "${NOT_FINAL}", so pelegate did not see the running task (does this pi-bg answer pi-bg:query? it needs jszaday/pi-bg#43): ${entryText(result)}`,
      );
    if (entries.some(isFinal)) break;
    check(
      Date.now() < doneBy,
      `the root's final report did not appear within ${SMOKE_BG.timeouts.scenarioMs} ms`,
    );
    await sleep(SMOKE.timeouts.pollMs);
  }
  ctx.mark("finalReport");

  // The hand-back: not final, and it lists the task.
  const handBack = entryText(entries.find((e) => entryText(e).includes('kind="result"')) ?? {});
  const taskId = /^- (bg\d+):/mu.exec(handBack)?.[1];
  check(
    taskId,
    `the hand-back does not list a background task id (expected "- bgN: ..."): ${handBack}`,
  );
  check(
    handBack.includes(SMOKE_BG.marker),
    `the hand-back lists ${taskId} but not the task's command (marker ${SMOKE_BG.marker}): ${handBack}`,
  );
  log(`hand-back ok: not final, lists ${taskId}`);

  // The stop report names the task and says the worker exited without being killed; that the task
  // itself shut down cleanly is proven below by its log.
  const stop = entries.find(
    (e) => e.message?.role === "toolResult" && e.message.toolName === "stop_agent",
  );
  check(stop, "the root never got a stop_agent result");
  const stopText = entryText(stop!);
  check(
    stopText.includes(`held 1 background task (${taskId})`),
    `the stop report does not name ${taskId} as the worker's one task: ${stopText}`,
  );
  check(
    stopText.includes("its process exited without this stop killing it"),
    `the stop report does not say the worker exited without being killed: ${stopText}`,
  );
  log(`stop report ok: names ${taskId}, worker not killed`);

  // The worker was told that unadopted leftovers are stopped, and that it may adopt them (#58).
  const told = walk(join(iso.dirs.agentDir, "sessions"), ".jsonl")
    .flatMap(readJsonl)
    .some(
      (e) =>
        e.customType === LEFTOVER_NOTICE_TYPE && entryText(e).includes("adopt it with bg_adopt"),
    );
  check(told, `no session holds pelegate's ${LEFTOVER_NOTICE_TYPE} notice naming bg_adopt`);

  // The task ran its TERM trap.
  check(existsSync(ctx.logFile), `the task never wrote ${ctx.logFile}: its command did not start`);
  const taskLog = readFileSync(ctx.logFile, "utf8");

  // The leftovers, recorded while the worker was still running: the adopted one alive (so adoption
  // worked from a child), the unadopted one stopped by the child's default (#58).
  check(
    taskLog.includes(LEFTOVERS_OK),
    `${ctx.logFile} lacks "${LEFTOVERS_OK}": the worker did not adopt one leftover and have the other stopped (this needs pi-bg 0.4.0 or later): ${taskLog}`,
  );
  log(`leftovers ok: adopted one kept, unadopted one stopped`);
  check(
    taskLog.includes(SMOKE_BG.cleanExit),
    `${ctx.logFile} lacks ${SMOKE_BG.cleanExit}, so the task's TERM trap did not run: ${taskLog}`,
  );
  log(`task log ok: ${SMOKE_BG.cleanExit}`);

  // No process of the task is left, and the worker's terminal is closed. The pids come from the
  // task's own log; a poll may or may not have seen more of it, such as a wrapper of its shell.
  const logged = loggedPids(taskLog);
  check(
    logged.length === 2,
    `${ctx.logFile} does not hold the pids of the task's shell and its sleep, so their exit cannot be asserted: ${taskLog}`,
  );
  const polled = [...ctx.environs].filter(([, p]) => p.cmd.includes(SMOKE_BG.marker));
  // Both leftovers too: the adopted one was killed by the worker.
  const leftovers = [...taskLog.matchAll(/^(?:adopt|leave)-pid (\d+)$/gmu)].map((m) =>
    Number(m[1]),
  );
  const taskPids = [...new Set([...logged, ...leftovers, ...polled.map(([pid]) => pid)])];
  const closeBy = Date.now() + SMOKE_BG.timeouts.closeMs;
  for (;;) {
    const left = (await hc.list(true)).filter((t) => t.labels?.["pelegate.run"]);
    const running = taskPids.filter(alive);
    if (!left.length && !running.length) break;
    check(
      Date.now() < closeBy,
      `${SMOKE_BG.timeouts.closeMs} ms after the stop, terminals ${left.map((t) => t.address).join(", ") || "none"} and task pids ${running.join(", ") || "none"} are still live`,
    );
    await sleep(SMOKE.timeouts.pollMs);
  }
  ctx.mark("childrenStopped");
  log(`close ok: worker terminal closed, task pids ${taskPids.join(" ")} gone`);
}
