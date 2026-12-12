import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeGuardMessage,
  GUARD_ENV,
  parseGuardMessage,
  runGuard,
  type GuardHost,
  type GuardMessage,
} from "./freehand-guard.ts";

async function* feed(messages: GuardMessage[], extra: string[] = []) {
  for (const m of messages) yield encodeGuardMessage(m).trimEnd();
  for (const line of extra) yield line;
}

/** A virtual process group: `survives` lists the signals it ignores before it ends. */
function fakeHost(
  over: {
    platform?: string;
    environ?: string | Error | (() => string);
    survives?: string[];
    alive?: boolean;
  } = {},
) {
  const signals: Array<string | number> = [];
  const records: string[] = [];
  let alive = over.alive ?? true;
  const survives = [...(over.survives ?? [])];
  const host: GuardHost = {
    platform: over.platform ?? "linux",
    readEnviron: () => {
      if (over.environ instanceof Error) throw over.environ;
      if (typeof over.environ === "function") return over.environ();
      return over.environ ?? `A=1\0${GUARD_ENV}=tok\0B=2`;
    },
    signalGroup: (_pgid, signal) => {
      if (!alive) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      signals.push(signal);
      if (signal !== 0 && !survives.includes(String(signal))) alive = false;
    },
    sleep: async () => {},
    record: (text) => records.push(text),
  };
  return { host, signals, records };
}

const OPTIONS = { graceMs: 100, pollMs: 50 };
const RUN: GuardMessage = { op: "run", pid: 4242, token: "tok" };

test("EOF with an active run ends the proven group with SIGINT and records it", async () => {
  const { host, signals, records } = fakeHost();
  const out = await runGuard(feed([RUN]), host, OPTIONS);
  assert.deepEqual(out, [{ pid: 4242, result: "ended", signal: "SIGINT" }]);
  assert.deepEqual(
    signals.filter((s) => s !== 0),
    ["SIGINT"],
  );
  assert.match(records.join("\n"), /group 4242.*ended after SIGINT/);
});

test("a group that ignores SIGINT and SIGTERM is ended by SIGKILL, each after its grace", async () => {
  const { host, signals } = fakeHost({ survives: ["SIGINT", "SIGTERM"] });
  const out = await runGuard(feed([RUN]), host, OPTIONS);
  assert.deepEqual(out, [{ pid: 4242, result: "ended", signal: "SIGKILL" }]);
  assert.deepEqual(
    signals.filter((s) => s !== 0),
    ["SIGINT", "SIGTERM", "SIGKILL"],
  );
});

test("a group that survives SIGKILL is reported with the action", async () => {
  const { host, records } = fakeHost({
    survives: ["SIGINT", "SIGTERM", "SIGKILL"],
  });
  const out = await runGuard(feed([RUN]), host, OPTIONS);
  assert.equal(out[0]?.result, "refused");
  assert.match(records.join("\n"), /still alive after SIGKILL\. Action: end it by hand/);
});

test("EOF with no active run signals nothing (a run that ended, or none)", async () => {
  for (const messages of [[], [RUN, { op: "end", pid: 4242 } as GuardMessage]]) {
    const { host, signals, records } = fakeHost();
    assert.deepEqual(await runGuard(feed(messages), host, OPTIONS), []);
    assert.deepEqual(signals, []);
    assert.deepEqual(records, []);
  }
});

test("identity mismatch (a reused pid) signals nothing and records the reason", async () => {
  const { host, signals, records } = fakeHost({
    environ: `A=1\0${GUARD_ENV}=other`,
  });
  const out = await runGuard(feed([RUN]), host, OPTIONS);
  assert.equal(out[0]?.result, "refused");
  assert.deepEqual(signals, []);
  assert.match(
    records.join("\n"),
    /does not carry this run's token.*nothing was signalled.*Action:/,
  );
});

test("an environment that cannot be read for another reason signals nothing", async () => {
  const { host, signals, records } = fakeHost({
    environ: Object.assign(new Error("permission denied"), { code: "EACCES" }),
  });
  const out = await runGuard(feed([RUN]), host, OPTIONS);
  assert.equal(out[0]?.result, "refused");
  assert.deepEqual(signals, []);
  assert.match(records.join("\n"), /could not be read.*permission denied/);
});

test("leader gone but members left: the reserved group is ended; leader and group gone: nothing", async () => {
  const enoent = Object.assign(new Error("gone"), { code: "ENOENT" });
  const live = fakeHost({ environ: enoent });
  const out = await runGuard(feed([RUN]), live.host, OPTIONS);
  assert.deepEqual(out, [{ pid: 4242, result: "ended", signal: "SIGINT" }]);
  assert.match(live.records.join("\n"), /leader has exited but the group still has members/);
  const dead = fakeHost({ environ: enoent, alive: false });
  assert.deepEqual(await runGuard(feed([RUN]), dead.host, OPTIONS), [
    { pid: 4242, result: "gone" },
  ]);
  assert.deepEqual(dead.signals, []);
});

test("off Linux and for pids 0 and 1 nothing is signalled", async () => {
  const mac = fakeHost({ platform: "darwin" });
  assert.equal((await runGuard(feed([RUN]), mac.host, OPTIONS))[0]?.result, "refused");
  assert.deepEqual(mac.signals, []);
  assert.match(mac.records.join("\n"), /only verified on Linux/);
  for (const pid of [0, 1]) {
    const w = fakeHost();
    await runGuard(feed([{ op: "run", pid, token: "tok" }]), w.host, OPTIONS);
    assert.deepEqual(w.signals, []);
  }
});

test("malformed lines are ignored and noted; messages parse and round-trip", async () => {
  const { host, signals, records } = fakeHost();
  const out = await runGuard(
    feed([RUN], ["not json", '{"op":"run","pid":"x"}', ""]),
    host,
    OPTIONS,
  );
  assert.equal(out[0]?.result, "ended");
  assert.equal(records.filter((r) => /malformed/.test(r)).length, 2);
  assert.ok(signals.length > 0);
  assert.deepEqual(parseGuardMessage(encodeGuardMessage(RUN)), RUN);
  assert.equal(parseGuardMessage('{"op":"run","pid":5,"token":""}'), undefined);
});

test("the proof is taken again before each escalation: a pid that changes hands stops the signals", async () => {
  let reads = 0;
  const { host, signals, records } = fakeHost({
    survives: ["SIGINT", "SIGTERM"],
    // the leader carries the token for the SIGINT step, then the pid belongs to another process
    environ: () => (++reads === 1 ? `A=1\0${GUARD_ENV}=tok` : `A=1\0${GUARD_ENV}=other`),
  });
  const out = await runGuard(feed([RUN]), host, OPTIONS);
  assert.equal(out[0]?.result, "refused");
  assert.deepEqual(
    signals.filter((s) => s !== 0),
    ["SIGINT"],
    "SIGTERM and SIGKILL never reach the stranger",
  );
  assert.equal(reads, 2);
  assert.match(
    records.join("\n"),
    /does not carry this run's token.*no further signal was sent \(SIGINT had been sent\).*Action:/,
  );
});

test("a leader that exits between escalation steps ends the run without a harder signal", async () => {
  let reads = 0;
  const enoent = Object.assign(new Error("gone"), { code: "ENOENT" });
  const { host, signals } = fakeHost({
    survives: ["SIGINT"],
    environ: () => {
      if (++reads === 1) return `A=1\0${GUARD_ENV}=tok`;
      throw enoent;
    },
  });
  const out = await runGuard(feed([RUN]), host, { graceMs: 50, pollMs: 50 });
  // the group still has members (it ignored SIGINT), so it is ended on the reserved id, by SIGTERM
  assert.equal(out[0]?.result, "ended");
  assert.deepEqual(
    signals.filter((s) => s !== 0),
    ["SIGINT", "SIGTERM"],
  );
});

test("an empty environment (a zombie leader) is refused with its cause and the action, nothing signalled", async () => {
  const { host, signals, records } = fakeHost({ environ: "" });
  const out = await runGuard(feed([RUN]), host, OPTIONS);
  assert.equal(out[0]?.result, "refused");
  assert.deepEqual(signals, []);
  assert.match(
    records.join("\n"),
    /environment of pid 4242 is empty.*zombie.*nothing was signalled.*Action:/,
  );
});
