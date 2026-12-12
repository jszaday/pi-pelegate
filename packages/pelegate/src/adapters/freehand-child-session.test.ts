import assert from "node:assert/strict";
import test from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import type { SettledInfo } from "../ports/runtime.ts";
import type { FreehandEvent, FreehandRunOutcome } from "./freehand-events.ts";
import {
  FREEHAND_CHILD_PREAMBLE,
  FreehandChildSession,
  freehandCallsPreamble,
} from "./freehand-child-session.ts";
import type { FreehandLauncher, FreehandRun, FreehandSpawn } from "./freehand-process.ts";

/** A scripted FreeHand: each launch is recorded and finishes when the test says so. */
function fake() {
  const launches: {
    spawn: FreehandSpawn;
    interrupts: number;
    finish(outcome: Partial<FreehandRunOutcome>, events?: FreehandEvent[]): Promise<void>;
  }[] = [];
  const launcher: FreehandLauncher = (spawn) => {
    let resolve!: (o: FreehandRunOutcome) => void;
    const done = new Promise<FreehandRunOutcome>((r) => (resolve = r));
    const entry = {
      spawn,
      interrupts: 0,
      async finish(outcome: Partial<FreehandRunOutcome>, events: FreehandEvent[] = []) {
        for (const e of events) spawn.onEvent(e);
        resolve({
          code: 0,
          signal: null,
          stderrTail: "",
          malformedLines: 0,
          toolStarts: 0,
          ...outcome,
        });
        await new Promise((r) => setImmediate(r));
      },
    };
    launches.push(entry);
    const run: FreehandRun = {
      pid: 4242,
      interrupt() {
        entry.interrupts++;
        return true;
      },
      done,
    };
    return run;
  };
  return { launches, launcher };
}

function make(
  options: {
    instructions?: string;
    cliCommand?: string;
    policyNote?: () => string | undefined;
  } = {},
) {
  const f = fake();
  const logger = new CapturingLogger();
  const activity: string[] = [];
  const session = new FreehandChildSession({
    sessionId: "sid",
    launcher: f.launcher,
    command: "/opt/freehand",
    cwd: "/work",
    env: { FREEHAND_HOME: "/h" },
    extraArgs: ["--model", "qwen3-8b"],
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    ...(options.cliCommand !== undefined ? { cliCommand: options.cliCommand } : {}),
    clock: new FakeClock(0),
    logger,
    onActivity: (a) => activity.push(a),
    ...(options.policyNote !== undefined ? { policyNote: options.policyNote } : {}),
  });
  const settled: SettledInfo[] = [];
  session.onSettled((info) => settled.push(info));
  return { ...f, session, settled, activity, logger };
}

const sessionEvent = (id: string): FreehandEvent => ({ type: "session", id, schema: 1 });
const resultEvent = (summary: string): Extract<FreehandEvent, { type: "result" }> => ({
  type: "result",
  status: "done",
  summary,
  model: "qwen3-8b",
  usage: { input_tokens: 100, output_tokens: 5, cached_tokens: 0, cost_usd: 0 },
});

test("a request starts a fresh run with the preamble and settles with the summary", async () => {
  const m = make({ instructions: "Be terse." });
  assert.equal(m.session.isIdle(), true);
  m.session.sendUserMessage("<pelegate>do it</pelegate>", "prompt");
  assert.equal(m.session.isIdle(), false);
  const [run] = m.launches;
  assert.deepEqual(run!.spawn.args, ["--model", "qwen3-8b", "-p", "-", "--json"]);
  assert.equal(run!.spawn.command, "/opt/freehand");
  assert.equal(run!.spawn.cwd, "/work");
  assert.equal(
    run!.spawn.stdin,
    `${FREEHAND_CHILD_PREAMBLE}\n\nBe terse.\n\n<pelegate>do it</pelegate>`,
  );
  await run!.finish({ result: resultEvent("pong") }, [sessionEvent("fh-1"), resultEvent("pong")]);
  assert.deepEqual(m.settled, [{ aborted: false, finalText: "pong" }]);
  assert.equal(m.session.isIdle(), true);
  assert.deepEqual(m.activity, ["working", "idle"]);
  assert.deepEqual(m.session.model(), { id: "qwen3-8b" });
  assert.equal(m.session.sessionUsage()?.input, 100);
});

test("the next run resumes the FreeHand session by id and carries no preamble", async () => {
  const m = make();
  m.session.sendUserMessage("one", "prompt");
  await m.launches[0]!.finish({ result: resultEvent("a") }, [
    sessionEvent("fh-1"),
    resultEvent("a"),
  ]);
  m.session.sendUserMessage("two", "prompt");
  assert.deepEqual(m.launches[1]!.spawn.args, [
    "--resume",
    "fh-1",
    "--model",
    "qwen3-8b",
    "-p",
    "-",
    "--json",
  ]);
  assert.equal(m.launches[1]!.spawn.stdin, "two");
});

test("without a session id from the first run, the next run falls back to -c", async () => {
  const m = make();
  m.session.sendUserMessage("one", "prompt");
  await m.launches[0]!.finish({ result: resultEvent("a") }, [resultEvent("a")]);
  m.session.sendUserMessage("two", "prompt");
  assert.equal(m.launches[1]!.spawn.args[0], "-c");
});

test("a steer mid-run waits for the turn boundary and runs before the settle", async () => {
  const m = make();
  m.session.sendUserMessage("first", "prompt");
  m.session.sendUserMessage("also this", "steer");
  assert.equal(m.launches.length, 1, "nothing is injected into the running turn");
  await m.launches[0]!.finish({ result: resultEvent("a") }, [
    sessionEvent("fh-1"),
    resultEvent("a"),
  ]);
  assert.deepEqual(m.settled, [], "the assignment is not over: the steer is still to run");
  assert.equal(m.launches.length, 2);
  assert.equal(m.launches[1]!.spawn.stdin, "also this");
  assert.equal(m.session.isIdle(), false);
  await m.launches[1]!.finish({ result: resultEvent("b") }, [resultEvent("b")]);
  assert.deepEqual(m.settled, [{ aborted: false, finalText: "b" }]);
  assert.deepEqual(m.activity, ["working", "working", "idle"]);
});

test("abort sends one SIGINT to the run it spawned and exit 130 settles as aborted", async () => {
  const m = make();
  m.session.sendUserMessage("sleep", "prompt");
  m.session.abort();
  m.session.abort();
  assert.equal(m.launches[0]!.interrupts, 1, "once per run");
  await m.launches[0]!.finish({ code: 130 });
  assert.deepEqual(m.settled, [{ aborted: true }]);
  assert.equal(m.session.isIdle(), true);
  m.session.abort(); // idle: no process to signal
  assert.equal(m.launches[0]!.interrupts, 1);
});

test("the owner's continuation after an interrupt starts a new run in the same FreeHand session", async () => {
  const m = make();
  m.session.sendUserMessage("long", "prompt");
  await new Promise((r) => setImmediate(r));
  m.launches[0]!.spawn.onEvent(sessionEvent("fh-1"));
  m.session.abort();
  await m.launches[0]!.finish({ code: 130 });
  m.session.sendUserMessage("do this instead", "prompt");
  assert.deepEqual(m.launches[1]!.spawn.args.slice(0, 2), ["--resume", "fh-1"]);
  assert.equal(m.launches[1]!.spawn.stdin, "do this instead");
});

test("a failed run settles with the error and leaves queued text for the next run", async () => {
  const m = make();
  m.session.sendUserMessage("first", "prompt");
  m.session.sendUserMessage("steer", "steer");
  await m.launches[0]!.finish({ code: 1, stderrTail: "boom" });
  assert.equal(m.settled.length, 1);
  assert.match(m.settled[0]!.error ?? "", /boom/);
  assert.equal(m.launches.length, 1, "no run is started after a failure");
  assert.equal(m.session.isIdle(), false, "the steer is still queued");
});

test("a launcher that throws leaves the text queued and propagates for the runtime's retry", () => {
  const session = new FreehandChildSession({
    sessionId: "sid",
    launcher: () => {
      throw new Error("spawn exploded");
    },
    command: "/x",
    cwd: "/w",
    env: {},
    extraArgs: [],
    clock: new FakeClock(0),
    logger: new CapturingLogger(),
  });
  assert.throws(() => session.sendUserMessage("x", "prompt"), /spawn exploded/);
  assert.equal(session.isIdle(), false);
});

test("an unknown --json schema is warned about once", async () => {
  const m = make();
  m.session.sendUserMessage("x", "prompt");
  m.launches[0]!.spawn.onEvent({ type: "session", id: "a", schema: 9 });
  m.launches[0]!.spawn.onEvent({ type: "session", id: "a", schema: 9 });
  assert.equal(m.logger.lines.filter((e) => /schema 9/.test(e.message)).length, 1);
});

test("dispose interrupts a running turn and stops reporting settles", async () => {
  const m = make();
  m.session.sendUserMessage("x", "prompt");
  m.session.dispose();
  assert.equal(m.launches[0]!.interrupts, 1);
  await m.launches[0]!.finish({ code: 130 });
  assert.deepEqual(m.settled, []);
  assert.throws(() => m.session.sendUserMessage("y", "prompt"), /shutting down/);
});

test("with a call command the first prompt teaches notify, ask (end the turn) and attach; without one it does not", () => {
  const withCli = make({ cliCommand: "node main.ts child" });
  withCli.session.sendUserMessage("do it", "prompt");
  const prompt = withCli.launches[0]!.spawn.stdin;
  assert.equal(
    prompt,
    `${FREEHAND_CHILD_PREAMBLE}\n\n${freehandCallsPreamble("node main.ts child")}\n\ndo it`,
  );
  assert.match(prompt, /node main\.ts child notify "<message>"/);
  assert.match(
    prompt,
    /node main\.ts child ask "<question>".*you must stop: reply with plain text only and call no tool/,
  );
  assert.match(prompt, /node main\.ts child attach <ref>/);
  const without = make();
  without.session.sendUserMessage("do it", "prompt");
  assert.doesNotMatch(without.launches[0]!.spawn.stdin, /child ask/);
});

test("policy refusals are added to the result text once, at the settle, not between steered runs", async () => {
  const notes = ["[note]", undefined];
  let reads = 0;
  const m = make({ policyNote: () => (reads++, notes.shift()) });
  m.session.sendUserMessage("work", "steer");
  m.session.sendUserMessage("more", "steer"); // queued while the first run is active
  await m.launches[0]!.finish({ result: resultEvent("one") }, [resultEvent("one")]);
  assert.equal(m.settled.length, 0, "a steered assignment runs on before it settles");
  assert.equal(reads, 0, "the note is not consumed between runs");
  await m.launches[1]!.finish({ result: resultEvent("two") }, [resultEvent("two")]);
  assert.equal(m.settled[0]!.finalText, "two\n\n[note]");
  m.session.sendUserMessage("again", "steer");
  await m.launches[2]!.finish({ result: resultEvent("three") }, [resultEvent("three")]);
  assert.equal(m.settled[1]!.finalText, "three", "nothing new was refused");
});

test("a failed run keeps its error and gains the note; an unreadable log is warned about, not fatal", async () => {
  const failing = make({ policyNote: () => "[note]" });
  failing.session.sendUserMessage("work", "steer");
  await failing.launches[0]!.finish({ code: 1, stderrTail: "boom" });
  assert.match(failing.settled[0]!.error ?? "", /\[note\]$/);
  const broken = make({
    policyNote: () => {
      throw new Error("EACCES");
    },
  });
  broken.session.sendUserMessage("work", "steer");
  await broken.launches[0]!.finish({ result: resultEvent("ok") }, [resultEvent("ok")]);
  assert.equal(broken.settled[0]!.finalText, "ok");
  assert.ok(broken.logger.at("warn").some((e) => /policy refusal log/.test(e.message)));
});
