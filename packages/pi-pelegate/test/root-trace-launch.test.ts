// The acceptance test of the trace (docs/design-trace.md, #482): a slow `terminal.read` during a launch,
// from the recorders of the owner and the child to the file that Perfetto opens.

import assert from "node:assert/strict";
import test from "node:test";
import { exportTrace, type TraceEventRecord } from "@jszaday/pelegate/core/trace-export";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { until } from "@jszaday/pelegate/testing/rpc-server";
import { rootWorld } from "./support/root-world.ts";
import { traced, traceHc } from "./support/trace-hc.ts";

/** The only event of this name and phase. */
const eventOf = (events: TraceEventRecord[], name: string, ph = "b") => {
  const found = events.filter((e) => e.name === name && e.ph === ph);
  assert.equal(found.length, 1, `${ph} ${name}`);
  return found[0]!;
};

const endOf = (events: TraceEventRecord[], begin: TraceEventRecord) =>
  events.find((e) => e.ph === "e" && e.name === begin.name && e.id2?.local === begin.id2?.local)!;

test("a launch with a slow terminal.read exports a trace that names it, its duration and the call behind it", async (t) => {
  const HELD_MS = 10_000;
  const world = rootWorld(t);
  // The writes are real and the clock is not: no timeout may end the wait on a slow disk.
  world.writeSettings({
    trace: { enabled: true },
    hc: { callTimeoutMs: 300_000 },
  });
  const hc = await traceHc(t, world);
  const trace = traced(world);
  const view = (): { events: TraceEventRecord[]; text: string } => {
    const { trace: written } = exportTrace({
      files: trace.files().map(({ id, file }) => ({ number: id.number, read: { ok: true, file } })),
      sameBootWithinMs: DEFAULTS.trace.bootToleranceMs,
    });
    return { events: written.traceEvents, text: JSON.stringify(written) };
  };

  // The child starts only when the test lets it, so the owner reads its screen meanwhile.
  let letStart!: () => void;
  const mayStart = new Promise<void>((resolve) => (letStart = resolve));
  world.beforeStart = (process) => {
    if (process.role !== "child") return;
    const start = process.pi.start.bind(process.pi);
    process.pi.start = async (...args) => {
      await mayStart;
      return start(...args);
    };
  };
  world.writeDefinition("poet", {});
  world.script = (child) => child.reply("SECRET-ANSWER");
  const owner = await world.startOwner();

  const release = hc.hold("terminal.read");
  const launchedAt = world.clock.now();
  const launching = owner.pi.callTool("delegate_agent", {
    definition: "poet",
    label: "secret-label",
    task: "SECRET-PROMPT",
  });
  await world.until(() => hc.server.count("terminal.read") === 1);
  const readAt = world.clock.now();
  const before = hc.server.count("terminal.list");
  const listing = owner.pi.callTool("list_peers", {});
  await until(() => hc.server.count("terminal.list") > before, "a call behind the read");
  const READ = "hc.terminal.read";
  /** How long the call is drawn, in milliseconds; 0 while no file has it. */
  const drawnFor = (events: TraceEventRecord[], name: string) => {
    const begin = events.find((e) => e.ph === "b" && e.name === name);
    return begin ? (endOf(events, begin).ts! - begin.ts!) / 1000 : 0;
  };

  // Unanswered, the read is as long as it has lasted by the last flush.
  await world.until(() => drawnFor(view().events, `${READ} (open)`) >= HELD_MS);
  const during = view().events;
  assert.ok(drawnFor(during, `${READ} (open)`) <= world.clock.now() - launchedAt);
  assert.equal(eventOf(during, "hc.terminal.list (open)").args?.behind, READ);
  assert.equal(eventOf(during, "delegation.delegate (open)").args?.outcome, "open");

  const releasedAt = world.clock.now();
  release();
  let listed = false;
  void listing.then(() => (listed = true));
  await until(() => listed, "the answers to the read and to the call behind it");
  letStart();
  const launched = await world.drive(launching);
  assert.equal(launched.isError, false, launched.text);
  await world.shutdownAll();
  assert.deepEqual(world.failures, []);

  const { events, text } = view();
  const read = eventOf(events, READ);
  const took = drawnFor(events, READ);
  assert.ok(took >= releasedAt - readAt && took <= releasedAt - launchedAt, String(took));
  assert.equal(read.args?.outcome, "ok");
  const behind = events.filter((e) => e.ph === "b" && e.args?.behind === READ);
  assert.ok(behind.some((e) => e.name === "hc.terminal.list"));
  assert.ok(events.some((e) => e.ph === "b" && e.name === `behind ${READ}`));

  // The arrow from the launch to the child.
  const run = eventOf(events, "hc.terminal.run");
  const start = eventOf(events, "process start");
  assert.equal(run.flow_out, true);
  assert.equal(start.flow_in, true);
  assert.equal(start.bind_id, run.bind_id);
  assert.notEqual(start.pid, run.pid);
  assert.ok(start.ts! > run.ts!);
  const processName = (pid: number) =>
    events.find((e) => e.name === "process_name" && e.pid === pid)?.args?.name;
  assert.match(String(processName(start.pid)), /^child \d+$/);
  assert.match(String(processName(run.pid)), /^owner \d+$/);

  const child = world.child("secret-label");
  for (const secret of [
    "secret-label",
    "SECRET-PROMPT",
    "SECRET-ANSWER",
    "poet",
    world.dir,
    world.workDir,
    owner.sessionId,
    child.sessionId,
    owner.terminal,
    child.terminal,
    child.env.PELEGATE_RUN_ID!,
    ...trace.files().map(({ id }) => id.process),
  ])
    assert.equal(text.includes(JSON.stringify(secret).slice(1, -1)), false, secret);
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.doesNotMatch(text, /"[^"]*\/[^"]*"/, "no path");
  assert.equal(
    new RegExp(`\\b${process.pid}\\b`).test(text.replace(/"ts":\d+/g, "")),
    false,
    "no pid",
  );
  assert.equal(text.includes(String(world.clock.now()).slice(0, 9)), false, "no wall-clock time");
});
