import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { shortRoot } from "../../test/support/short-root.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { waitFor } from "../../test/support/wait.ts";
import type { AgentLifecycle } from "../ports/records.ts";
import type { AgentStatus, AgentViewRow } from "../ports/services.ts";
import { ownerViewPath, publishOwnerView, readOwnerView } from "./claude-owner-view.ts";

const WRITE_MS = 1000;
const REFRESH_MS = 30_000;
const START = 1_000_000;
/** Above any process id a system gives out, so no process has it. */
const GONE = 2 ** 30;

function world(t: TestContext, options: { pid?: number; files?: Partial<typeof fsPromises> } = {}) {
  const path = ownerViewPath({ dataRoot: shortRoot(t), host: "h", env: {}, sessionId: "s" });
  const clock = new FakeClock(START);
  const logger = new CapturingLogger();
  const settings = settingsWith({
    ui: { statusLineWriteMs: WRITE_MS, statusLineRefreshMs: REFRESH_MS, statusLineMaxAgents: 3 },
  });
  let rows: AgentViewRow[] = [];
  const own = new Map<string, AgentLifecycle>();
  const listeners = new Set<() => void>();
  const view = publishOwnerView({
    path,
    clock,
    logger,
    pid: options.pid ?? process.pid,
    files: { ...fsPromises, ...options.files },
    settings,
    status: {
      snapshot: () => ({ agents: rows, stale: false, unavailable: false }),
      status: (label) => {
        const lifecycle = own.get(label);
        return lifecycle && ({ lifecycle } as AgentStatus);
      },
      onChange: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
  });
  const change = (...next: [string, AgentViewRow["state"]][]) => {
    rows = next.map(([label, state]) => ({ label, state, definition: "d", startedAt: 7 }));
    for (const [label] of next)
      if (!label.startsWith("deep"))
        own.set(label, label.startsWith("dead") ? "exited" : "running");
    for (const listener of listeners) listener();
  };
  /** A save that ended leaves a timer: for the next write, or for the next refresh. */
  const saved = () => waitFor(() => clock.pending > 0, { what: "the save to end" });
  const show = async (...next: Parameters<typeof change>) => {
    change(...next);
    await saved();
  };
  const pass = async (ms: number) => {
    clock.advance(ms);
    await saved();
  };
  const shown = async () =>
    (await readOwnerView(path, clock.now()))?.agents.map((a) => `${a.label} ${a.state}`);
  /** A file as another owner leaves it, dated `ageMs` ago. */
  const leave = (label: string, pid: number, ageMs = 0) => {
    mkdirSync(dirname(path), { recursive: true });
    const agents = [{ label, state: "working" }];
    const refreshMs = REFRESH_MS;
    writeFileSync(path, JSON.stringify({ version: 1, pid, refreshMs, maxAgents: 3, agents }));
    const seconds = (clock.now() - ageMs) / 1000;
    utimesSync(path, seconds, seconds);
  };
  return { path, clock, logger, settings, view, change, show, pass, shown, leave };
}

test("only this owner's own children are published, in a private file, and nothing before one exists", async (t) => {
  const x = world(t);
  x.change();
  assert.equal(x.clock.pending, 0);
  await x.show(["kid", "working"], ["deeper", "working"]);
  assert.deepEqual(await readOwnerView(x.path, START), {
    version: 1,
    pid: process.pid,
    refreshMs: REFRESH_MS,
    maxAgents: 3,
    agents: [{ label: "kid", state: "working", startedAt: 7 }],
  });
  assert.equal(statSync(x.path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(x.path)).mode & 0o777, 0o700);
  assert.equal(readdirSync(dirname(x.path)).length, 1, "no temporary file stays");
});

test("an agent that ended without finishing is exited, as in list_agents, not settling", async (t) => {
  const x = world(t);
  await x.show(["dead", "settling"], ["kid", "settling"], ["dead-stopped", "done"]);
  assert.deepEqual(await x.shown(), ["dead exited", "kid settling", "dead-stopped done"]);
});

test("a burst is written once at its start and once at the end of the interval", async (t) => {
  const x = world(t);
  await x.show(["kid", "starting"]);
  x.change(["kid", "working"]);
  x.change(["kid", "blocked"]);
  assert.deepEqual(await x.shown(), ["kid starting"]);
  await x.pass(WRITE_MS);
  assert.deepEqual(await x.shown(), ["kid blocked"]);
  await x.pass(WRITE_MS);
  // An update that shows the same is not written.
  rmSync(x.path);
  await x.show(["kid", "blocked"]);
  assert.equal(existsSync(x.path), false);
});

test("the file goes when no agent is left and when the owner closes", async (t) => {
  const x = world(t);
  await x.show(["kid", "working"]);
  await x.pass(WRITE_MS);
  await x.show();
  assert.equal(existsSync(x.path), false);
  x.clock.advance(WRITE_MS);
  assert.equal(x.clock.pending, 0, "no timer runs without agents");
  await x.show(["kid", "working"]);
  assert.equal(existsSync(x.path), true);
  await x.view.close();
  assert.deepEqual(readdirSync(dirname(x.path)), []);
  x.change(["kid", "lost"]);
  assert.equal(x.clock.pending, 0, "a closed owner does nothing");
});

test("a live owner keeps its unchanged file current, and only renews its time", async (t) => {
  const x = world(t);
  await x.show(["kid", "working"]);
  await x.pass(WRITE_MS);
  const { ino } = statSync(x.path);
  for (let i = 0; i < 5; i++) {
    await x.pass(REFRESH_MS - WRITE_MS);
    await x.pass(WRITE_MS);
  }
  assert.ok(x.clock.now() - START > 4 * REFRESH_MS);
  assert.deepEqual(await x.shown(), ["kid working"]);
  assert.equal(statSync(x.path).ino, ino, "the same file, not a rewritten one");
});

test("a write interval above the refresh interval does not make the owner's own file old", async (t) => {
  const x = world(t);
  x.settings.ui.statusLineRefreshMs = 1000;
  x.settings.ui.statusLineWriteMs = 60_000;
  const status = {
    snapshot: () => ({
      agents: [{ label: "kid", state: "working" as const, definition: "d" }],
      stale: false,
      unavailable: false,
    }),
    status: () => ({ lifecycle: "running" }) as AgentStatus,
    onChange: (listener: () => void) => {
      listener();
      return () => undefined;
    },
  };
  publishOwnerView({ ...x, status });
  await waitFor(() => x.clock.pending > 0, { what: "the write" });
  assert.equal((await readOwnerView(x.path, START))?.refreshMs, 60_000);
});

test("a dead owner's file is not shown, and the next owner replaces it", async (t) => {
  const x = world(t);
  x.leave("old", process.ppid);
  assert.deepEqual(await x.shown(), ["old working"], "control: a running process, a current file");
  x.leave("old", GONE);
  assert.equal(await x.shown(), undefined, "its process is gone");
  // The process id was given to another process, which does not renew the file.
  for (const age of [3 * REFRESH_MS + 1000, -3 * REFRESH_MS - 1000]) {
    x.leave("old", process.ppid, age);
    assert.equal(await x.shown(), undefined, `${age} ms old`);
  }
  await x.show(["kid", "working"]);
  assert.deepEqual(await x.shown(), ["kid working"]);
});

test("a second owner in the terminal waits for the first to leave", async (t) => {
  const x = world(t);
  x.leave("outer", process.ppid);
  await x.show(["inner", "working"]);
  assert.deepEqual(await x.shown(), ["outer working"]);
  rmSync(x.path);
  await x.pass(WRITE_MS);
  assert.deepEqual(await x.shown(), ["inner working"]);
  x.leave("outer", process.ppid);
  await x.view.close();
  assert.deepEqual(await x.shown(), ["outer working"], "closing leaves another owner's file");
});

test("a failed write removes the old states, is reported once and tried again", async (t) => {
  let full = false;
  const x = world(t, {
    files: {
      writeFile: async (...args: Parameters<typeof fsPromises.writeFile>) => {
        // As on a full disk: the file is made and its content does not fit.
        await fsPromises.writeFile(args[0], full ? "" : args[1], args[2]);
        if (full) throw new Error("ENOSPC: no space left on device");
      },
    },
  });
  await x.show(["kid", "working"]);
  await x.pass(WRITE_MS);
  full = true;
  await x.show(["kid", "blocked"]);
  assert.deepEqual(readdirSync(dirname(x.path)), [], "neither the old file nor a temporary one");
  await x.pass(WRITE_MS);
  assert.equal(x.logger.at("warn").filter((l) => /ENOSPC.*Action:/.test(l.message)).length, 1);
  full = false;
  await x.pass(WRITE_MS);
  assert.deepEqual(await x.shown(), ["kid blocked"]);
});

test("while a write hangs the owner goes on, starts no second one and then writes the newest state", async (t) => {
  const written: string[] = [];
  let release = () => {};
  const x = world(t, {
    files: {
      writeFile: async (...args: Parameters<typeof fsPromises.writeFile>) => {
        written.push(/"state":"(\w+)"/.exec(String(args[1]))![1]!);
        if (written.length === 1) await new Promise<void>((resolve) => (release = resolve));
        return fsPromises.writeFile(...args);
      },
    },
  });
  x.change(["kid", "starting"]);
  await waitFor(() => written.length === 1, { what: "the write to start" });
  x.change(["kid", "working"]);
  x.change(["kid", "blocked"]);
  x.clock.advance(REFRESH_MS);
  assert.deepEqual(written, ["starting"]);
  release();
  await waitFor(() => x.clock.pending > 0, { what: "the write to end" });
  await x.pass(WRITE_MS);
  assert.deepEqual(written, ["starting", "blocked"]);
  assert.deepEqual(await x.shown(), ["kid blocked"]);
});

test("closing waits for a write under way and leaves nothing, but not for ever", async (t) => {
  for (const hangs of [false, true]) {
    let release = () => {};
    let started = false;
    const x = world(t, {
      files: {
        writeFile: async (...args: Parameters<typeof fsPromises.writeFile>) => {
          started = true;
          await new Promise<void>((resolve) => (release = resolve));
          return fsPromises.writeFile(...args);
        },
      },
    });
    x.change(["kid", "working"]);
    await waitFor(() => started, { what: "the write to start" });
    let ended = false;
    const closed = x.view.close().then(() => (ended = true));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ended, false, "the write is still under way");
    if (hangs) x.clock.advance(x.settings.runtime.shutdownTimeoutMs);
    else release();
    await closed;
    assert.equal(x.logger.at("warn").length, hangs ? 1 : 0);
    assert.equal(x.clock.pending, 0);
    if (!hangs) assert.deepEqual(readdirSync(dirname(x.path)), []);
    release();
  }
});

test("publishing makes no synchronous file call that waits for the disk", async (t) => {
  const syncs = t.mock.method(fs, "fsyncSync");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const x = world(t);
  await x.show(["kid", "working"]);
  assert.match(readFileSync(x.path, "utf8"), /kid/);
  assert.equal(syncs.mock.callCount(), 0);
});

test("the place is the terminal inside hc, whatever the session, and the session outside it", () => {
  const env = { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/run/hc.sock" };
  const at = (patch: object) =>
    ownerViewPath({ dataRoot: join("/", "data"), host: "h", env, sessionId: "a", ...patch });
  assert.equal(at({}), at({ sessionId: "after-clear" }));
  assert.equal(at({ env: {} }), at({ env: { HC_TERMINAL_ID: "t1" } }));
  const places = [
    at({}),
    at({ host: "other" }),
    at({ env: { ...env, HC_TERMINAL_ID: "t2" } }),
    at({ env: { ...env, HC_TERMINAL_SOCKET: "/run/other.sock" } }),
    at({ env: {} }),
    at({ env: {}, sessionId: "b" }),
  ];
  assert.equal(new Set(places).size, places.length);
});
