import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { settledFromOutcome, type FreehandEvent } from "./freehand-events.ts";
import { spawnFreehand } from "./freehand-process.ts";

/**
 * A stand-in for `freehand -p - --json`: it reads the task from stdin and behaves as the task says.
 * It is a real process, so the spawn, stdin, stdout line parsing, SIGINT and exit paths are real.
 */
const FAKE = `#!${process.execPath}
let task = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (task += c));
process.stdin.on("end", () => {
  const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  emit({ type: "session", schema: 1, id: "fake-session", resumed: false });
  if (task.includes("hang")) {
    emit({ type: "model_call", turn: 1 });
    process.on("SIGINT", () => process.exit(130));
    setInterval(() => {}, 1000);
    return;
  }
  if (task.includes("garbage")) process.stdout.write("not json at all\\n");
  if (task.includes("crash")) {
    process.stderr.write("provider unreachable\\n");
    process.exit(1);
  }
  if (task.includes("silent")) process.exit(0);
  emit({ type: "tool_start", name: "bash", args: {} });
  emit({ type: "tool_end", name: "bash", result: "[exit 0]" });
  emit({ type: "result", status: "done", summary: "pong", model: "fake", usage: { model_calls: 2, tool_calls: 1 } });
});
`;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fhproc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "freehand");
  writeFileSync(command, FAKE);
  chmodSync(command, 0o755);
  const events: FreehandEvent[] = [];
  const start = (stdin: string, commandPath = command) =>
    spawnFreehand({
      command: commandPath,
      args: ["-p", "-", "--json"],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      stdin,
      onEvent: (e) => events.push(e),
    });
  return { start, events, dir };
}

test("a normal run delivers its events, then the outcome with the result", async (t) => {
  const { start, events } = setup(t);
  const run = start("say pong");
  assert.ok(typeof run.pid === "number");
  const outcome = await run.done;
  assert.equal(outcome.code, 0);
  assert.equal(outcome.toolStarts, 1);
  assert.equal(outcome.result?.summary, "pong");
  assert.deepEqual(
    events.map((e) => e.type),
    ["session", "tool_start", "tool_end", "result"],
  );
  assert.deepEqual(settledFromOutcome(outcome), { aborted: false, finalText: "pong" });
});

test("interrupt sends SIGINT to the spawned pid only and the exit settles as aborted", async (t) => {
  const ctx = setup(t);
  const run = ctx.start("hang");
  const events = ctx.events;
  // the model_call line proves the process reached its SIGINT handler
  for (let i = 0; i < 500 && !events.some((e) => e.type === "model_call"); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    events.some((e) => e.type === "model_call"),
    "the fake started its turn",
  );
  assert.equal(run.interrupt(), true);
  const outcome = await run.done;
  assert.equal(outcome.code, 130);
  assert.deepEqual(settledFromOutcome(outcome), { aborted: true });
  assert.equal(run.interrupt(), false, "after the exit there is nothing to signal");
});

test("a crash with stderr output is a failed settle carrying the stderr (negative control for completed)", async (t) => {
  const { start } = setup(t);
  const outcome = await start("crash").done;
  assert.equal(outcome.code, 1);
  const info = settledFromOutcome(outcome);
  assert.equal(info.finalText, undefined);
  assert.match(info.error ?? "", /provider unreachable/);
});

test("non-JSON output lines are counted, and an exit 0 without a result is an error", async (t) => {
  const { start } = setup(t);
  const garbage = await start("garbage").done;
  assert.equal(garbage.malformedLines, 1);
  assert.equal(garbage.result?.summary, "pong", "the valid events are still read");
  const silent = await start("silent").done;
  assert.equal(silent.result, undefined);
  assert.match(settledFromOutcome(silent).error ?? "", /no result event/);
});

test("a missing executable is reported as a spawn error with the action, never a hang", async (t) => {
  const { start, dir } = setup(t);
  const outcome = await start("x", join(dir, "nope")).done;
  assert.ok(outcome.spawnError);
  assert.match(settledFromOutcome(outcome).error ?? "", /launch\.freehandCommand/);
});
