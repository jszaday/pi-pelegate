// The pi-bg scenario's scripted model (scripts/smoke/script-bg.ts) and pi-bg source selection
// (scripts/smoke/pibg.ts). Pure, except for one test that runs the task's command in a shell.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { SMOKE, SMOKE_BG } from "../../scripts/smoke/config.ts";
import { piBgSource } from "../../scripts/smoke/pibg.ts";
import { NOTED, WAITING, type ScriptMessage } from "../../scripts/smoke/script.ts";
import {
  BG_FINAL_PREFIX,
  BG_UNEXPECTED,
  decideBg,
  LEFTOVER_ATTEMPTS,
  leftoverCheckCommand,
  leftoverCommand,
  LEFTOVERS_OK,
  loggedPids,
  NOT_FINAL,
  taskCommand,
  WORKER_DONE,
} from "../../scripts/smoke/script-bg.ts";
import { runningTasksNotice } from "@jszaday/pelegate/services/child-background";

const LOG = "/tmp/x/bg.log";
const user = (text: string): ScriptMessage => ({ role: "user", content: [{ type: "text", text }] });
const toolResult = (toolName: string, text = "ok"): ScriptMessage => ({
  role: "toolResult",
  toolName,
  content: [{ type: "text", text }],
});
const envelope = (text: string) => `<pelegate from="child:x" kind="result">\n${text}\n</pelegate>`;

test("the root delegates one worker, then waits", () => {
  assert.deepEqual(decideBg(0, [user("go")], LOG), [
    {
      type: "toolCall",
      name: "delegate_agent",
      arguments: { definition: SMOKE_BG.definition, label: SMOKE_BG.label, task: SMOKE_BG.task },
    },
  ]);
  assert.deepEqual(decideBg(0, [user("go"), toolResult("delegate_agent")], LOG), [
    { type: "text", text: WAITING },
  ]);
});

test("the root stops the worker on a not-final hand-back, as pelegate really words it", () => {
  // The text comes from pelegate's own formatter, so the marker cannot drift from the script.
  const notice = runningTasksNotice({
    runningTasks: [{ id: "bg1", command: "sleep 600" }],
  }).join("\n");
  assert.ok(notice.includes(NOT_FINAL), notice);
  const history = [user("go"), toolResult("delegate_agent"), user(envelope(`done\n${notice}`))];
  assert.deepEqual(decideBg(0, history, LOG), [
    { type: "toolCall", name: "stop_agent", arguments: { agent: SMOKE_BG.label } },
  ]);
});

test("negative: a final hand-back is not stopped and is reported as unexpected", () => {
  const history = [user("go"), toolResult("delegate_agent"), user(envelope("done"))];
  const blocks = decideBg(0, history, LOG);
  assert.deepEqual(blocks, [{ type: "text", text: BG_UNEXPECTED }]);
  assert.ok(!BG_UNEXPECTED.startsWith(BG_FINAL_PREFIX), "must not look like the final report");
});

test("the root's final report carries the stop report", () => {
  const history = [user("go"), toolResult("stop_agent", "Stopped agent worker. held 1 task (bg1)")];
  const [block] = decideBg(0, history, LOG);
  assert.equal(block?.type, "text");
  const text = block?.type === "text" ? block.text : "";
  assert.ok(text.startsWith(BG_FINAL_PREFIX), text);
  assert.ok(text.includes("held 1 task (bg1)"), text);
});

const leftoverResult = toolResult(
  "bash",
  "adopt-pid 11\nleave-pid 12\n\nAction: adopt one as a background task with bg_adopt (id bg1 and the pid) until the end of your next turn, or stop them.",
);
const adoptResult = toolResult(
  "bg_adopt",
  "Adopted pid 11 of bg1 as bg2. It runs in the background.",
);
const checkResult = toolResult("bash", LEFTOVERS_OK);
const killResult = toolResult("bg_kill", "killed bg2");

test("#58: the worker adopts one leftover, checks both, then kills the adopted one", () => {
  const call = (...history: ScriptMessage[]) => decideBg(1, [user("task"), ...history], LOG)[0];
  assert.deepEqual(call(), {
    type: "toolCall",
    name: "bash",
    arguments: { command: leftoverCommand(LOG), description: "smoke leftovers" },
  });
  assert.deepEqual(call(leftoverResult), {
    type: "toolCall",
    name: "bg_adopt",
    arguments: { id: "bg1", pid: 11 },
  });
  assert.deepEqual(call(leftoverResult, adoptResult), {
    type: "toolCall",
    name: "bash",
    arguments: { command: leftoverCheckCommand(LOG, "11", "12"), description: "smoke check" },
  });
  assert.deepEqual(call(leftoverResult, adoptResult, checkResult), {
    type: "toolCall",
    name: "bg_kill",
    arguments: { id: "bg2" },
  });
  // Negative control: a refused adoption ends the turn.
  assert.deepEqual(call(leftoverResult, toolResult("bg_adopt", "refused"), checkResult), {
    type: "text",
    text: NOTED,
  });
});

test("#58: the worker repeats its leftovers while no result reports them", () => {
  const unreported = (a: number, b: number) =>
    toolResult(
      "bash",
      `adopt-pid ${a}\nleave-pid ${b}\n\nThe scan for processes left running by this command did not finish in time; bg_status with id bg1 shows them if there are any.`,
    );
  const call = (...history: ScriptMessage[]) => decideBg(1, [user("task"), ...history], LOG)[0];
  assert.deepEqual(call(unreported(21, 22)), {
    type: "toolCall",
    name: "bash",
    arguments: {
      command: `kill 21 22 2>/dev/null; sleep 1; ${leftoverCommand(LOG)}`,
      description: "smoke leftovers",
    },
  });
  // The report of the repeated pair is the one acted on.
  assert.deepEqual(call(unreported(21, 22), leftoverResult), {
    type: "toolCall",
    name: "bg_adopt",
    arguments: { id: "bg1", pid: 11 },
  });
  assert.deepEqual(call(unreported(21, 22), leftoverResult, adoptResult), {
    type: "toolCall",
    name: "bash",
    arguments: { command: leftoverCheckCommand(LOG, "11", "12"), description: "smoke check" },
  });
  // Negative control: the repeats are bounded.
  const never = Array.from({ length: LEFTOVER_ATTEMPTS }, () => unreported(21, 22));
  assert.deepEqual(call(...never), { type: "text", text: NOTED });
});

test("the worker starts a background task that traps TERM and logs a clean exit", () => {
  const history = [user("task"), leftoverResult, adoptResult, checkResult, killResult];
  const [block] = decideBg(1, history, LOG);
  assert.equal(block?.type, "toolCall");
  if (block?.type !== "toolCall") return;
  assert.equal(block.name, "bash");
  assert.equal(block.arguments.run_in_background, true);
  const command = String(block.arguments.command);
  assert.equal(command, taskCommand(LOG));
  assert.match(command, /trap '.*clean-exit >> "\/tmp\/x\/bg\.log".*' TERM/u);
  assert.ok(command.includes(SMOKE_BG.marker));
  // The marker must not be the pi-bg-visible description, only the command, to find the process.
  assert.notEqual(block.arguments.description, undefined);
});

/** Polls until `done` holds, and fails after a bound so that the test's cleanup still runs. */
async function until(what: string, done: () => boolean): Promise<void> {
  for (let polls = 0; !done(); polls++) {
    assert.ok(polls < 200, `${what} did not happen`);
    await sleep(SMOKE.timeouts.pollMs / 10);
  }
}

test("the task logs the pids of its shell and its sleep, and TERM ends both cleanly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-smoke-bg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "bg.log");
  writeFileSync(log, "");
  // A process group of its own, as in pi-bg, so that cleanup reaches the sleep as well.
  const shell = spawn("bash", ["-c", taskCommand(log)], {
    stdio: ["ignore", "pipe", "ignore"],
    detached: true,
  });
  const exited = once(shell, "exit");
  // The sleep inherits the pipe, so it closes only when both have exited, zombie or not.
  let closed = false;
  shell.once("close", () => (closed = true));
  shell.stdout.resume();
  t.after(() => {
    try {
      process.kill(-shell.pid!, "SIGKILL");
    } catch {
      // The whole group is gone, as it should be.
    }
  });
  const pids = () => loggedPids(readFileSync(log, "utf8"));
  await until("logging both pids", () => pids().length === 2);
  const [shellPid, sleepPid] = pids();
  assert.equal(shellPid, shell.pid);
  process.kill(sleepPid!, 0); // Throws unless the sleep is there.
  // Only the shell gets the signal, so the sleep ends only if the trap ends it.
  shell.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.ok(readFileSync(log, "utf8").endsWith(`${SMOKE_BG.cleanExit}\n`));
  await until("the sleep's exit", () => closed);
});

test("the worker ends its turn with the task running, and ignores pelegate's nudge", () => {
  const history = [user("task"), killResult, toolResult("bash")];
  assert.deepEqual(decideBg(1, history, LOG), [{ type: "text", text: WORKER_DONE }]);
  const nudged = [...history, user("You are about to hand back your result ...")];
  assert.deepEqual(decideBg(1, nudged, LOG), [{ type: "text", text: NOTED }]);
  // Negative control: no bash call is repeated once one has run.
  assert.ok(!decideBg(1, nudged, LOG).some((b) => b.type === "toolCall"));
});

test("pi-bg source: default ref, ref and url overrides, path wins, bad ref refused", () => {
  assert.deepEqual(piBgSource({}), {
    kind: "ref",
    ref: "main",
    url: "https://github.com/jszaday/pi-bg",
  });
  assert.deepEqual(
    piBgSource({ PELEGATE_SMOKE_PIBG_REF: "feat/task-events", PELEGATE_SMOKE_PIBG_URL: "u" }),
    { kind: "ref", ref: "feat/task-events", url: "u" },
  );
  assert.deepEqual(piBgSource({ PELEGATE_SMOKE_PIBG_PATH: "/a/b", PELEGATE_SMOKE_PIBG_REF: "x" }), {
    kind: "path",
    path: "/a/b",
  });
  assert.throws(() => piBgSource({ PELEGATE_SMOKE_PIBG_REF: "--upload-pack=x" }), /branch or tag/u);
  assert.throws(
    () => piBgSource({ PELEGATE_SMOKE_PIBG_URL: "--upload-pack=touch /tmp/x" }),
    /repository URL/u,
  );
  assert.throws(() => piBgSource({ PELEGATE_SMOKE_PIBG_URL: "a b" }), /repository URL/u);
});
