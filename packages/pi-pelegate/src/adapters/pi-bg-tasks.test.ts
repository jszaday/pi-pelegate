// Contract-drift tests for the pi-bg event contract v1 (frozen): the stub serves exactly the shape
// pi-bg's side defines, copied here because the extensions share no code.

import assert from "node:assert/strict";
import test from "node:test";
import { PI_BG_QUERY_CHANNEL, PiBgTasks, type PiEventEmitter } from "./pi-bg-tasks.ts";

type BgTaskSnapshot = {
  id: string;
  command: string;
  state: "foreground" | "background" | "exited" | "killed" | "timed_out" | "spawn_failed";
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  description?: string;
};
type BgQuery = { v: 1; reply?: { v: 1; running: BgTaskSnapshot[] } };

const snap = (patch: Partial<BgTaskSnapshot> = {}): BgTaskSnapshot => ({
  id: "bg3",
  command: "npm test",
  state: "background",
  startedAt: 1,
  ...patch,
});

/** pi-bg as the contract describes it: fills `reply` synchronously on `pi-bg:query`. */
function stubBg(running: BgTaskSnapshot[]): PiEventEmitter & { queries: BgQuery[] } {
  const queries: BgQuery[] = [];
  return {
    queries,
    emit(channel, data) {
      if (channel !== "pi-bg:query") return;
      const query = data as BgQuery;
      queries.push(query);
      query.reply = { v: 1, running };
    },
  };
}

test("pi-bg: the query uses channel pi-bg:query with v 1 and reads the synchronous reply", () => {
  assert.equal(PI_BG_QUERY_CHANNEL, "pi-bg:query");
  const bus = stubBg([
    snap({ description: "suite" }),
    snap({ id: "bg4", command: "make", state: "foreground" }),
  ]);
  const tasks = new PiBgTasks(bus);
  assert.deepEqual(tasks.running(), [
    { id: "bg3", command: "npm test", description: "suite" },
    { id: "bg4", command: "make" },
  ]);
  assert.equal(bus.queries.length, 1);
  assert.equal(bus.queries[0]!.v, 1);
  tasks.running();
  assert.equal(bus.queries.length, 2, "asked afresh on every call, never cached");
});

test("pi-bg: nothing is queried at construction", () => {
  const bus = stubBg([snap()]);
  new PiBgTasks(bus);
  assert.equal(bus.queries.length, 0);
});

test("pi-bg negative controls: absent, unknown version, malformed or finished entries mean none", () => {
  assert.deepEqual(new PiBgTasks({ emit() {} }).running(), [], "no reply: pi-bg absent");
  const reply = (r: unknown): PiEventEmitter => ({
    emit: (_c, data) => {
      (data as { reply?: unknown }).reply = r;
    },
  });
  assert.deepEqual(new PiBgTasks(reply({ v: 2, running: [snap()] })).running(), [], "unknown v");
  assert.deepEqual(new PiBgTasks(reply({ v: 1 })).running(), [], "no running list");
  assert.deepEqual(new PiBgTasks(reply("nope")).running(), [], "reply not an object");
  assert.deepEqual(
    new PiBgTasks(
      reply({
        v: 1,
        running: [
          null,
          { id: "", command: "x", state: "background" },
          { id: "bg1", state: "background" },
          snap({ id: "bg2", state: "exited" }),
          snap({ id: "bg5" }),
        ],
      }),
    ).running(),
    [{ id: "bg5", command: "npm test" }],
    "bad or terminal entries are skipped one by one",
  );
});

test("pi-bg: a throwing bus is read as nothing running", () => {
  const bus: PiEventEmitter = {
    emit() {
      throw new Error("bus down");
    },
  };
  assert.deepEqual(new PiBgTasks(bus).running(), []);
});
