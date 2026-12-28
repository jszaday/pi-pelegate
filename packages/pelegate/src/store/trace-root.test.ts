import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  bootstrap,
  RUN_ID,
  settingsWith,
  storeWorkspace,
} from "../../test/support/store-fixtures.ts";
import type { BootstrapRecord } from "../ports/records.ts";
import type { Settings } from "../settings/schema.ts";
import { traceDirectories } from "./trace-files.ts";
import { readTraceDirectory } from "./trace-read.ts";
import { openTrace, ownerTraceSettings } from "./trace-root.ts";

const ON = settingsWith({ trace: { enabled: true } });
const OFF = settingsWith();

function open(t: TestContext, settings: Settings, hostId: () => string | undefined) {
  const w = storeWorkspace(settings);
  t.after(w.cleanup);
  const recorder = openTrace({
    role: "child",
    run: RUN_ID,
    depth: 2,
    terminal: "t7",
    dataRoot: w.dir,
    settings: () => settings,
    clock: w.clock,
    hostId,
    traceClock: { monotonicUs: () => 5_000_000, uptimeMs: () => 1500 },
  });
  t.after(() => recorder?.close());
  const read = () =>
    readTraceDirectory({ dir: traceDirectories(w.dir).live, settings: () => settings }).files;
  return { ...w, recorder, read };
}

test("off touches nothing: no recorder, timer or directory, and the host is not asked for its id", (t) => {
  let asked = 0;
  const hostId = () => `host-${++asked}`;
  const off = open(t, OFF, hostId);
  assert.equal(off.recorder, undefined);
  assert.equal(asked, 0);
  assert.equal(off.clock.pending, 0);
  assert.deepEqual(readdirSync(off.dir), []);
  const on = open(t, ON, hostId);
  assert.ok(on.recorder);
  assert.equal(asked, 1);
  assert.equal(on.read().length, 1);
});

test("the head says who the process is and when it started, and holds the host's id only as a hash", (t) => {
  const w = open(t, ON, () => "host-1");
  const { head } = w.read()[0]!.file;
  assert.deepEqual(
    [head.role, head.run, head.depth, head.terminal, head.pid],
    ["child", RUN_ID, 2, "t7", process.pid],
  );
  assert.equal(head.startMs, w.clock.now() - 1500);
  assert.equal(head.startUs, 3_500_000);
  assert.equal(head.hostHash, createHash("sha256").update("host-1").digest("hex"));
  assert.equal(head.bootHash !== undefined, process.platform === "linux");
});

test("a host that cannot be named is left out, and the process records all the same", (t) => {
  const thrown = open(t, ON, () => {
    throw new Error("no home directory");
  });
  assert.equal(thrown.read()[0]!.file.head.hostHash, undefined);
  assert.equal(open(t, ON, () => undefined).read()[0]!.file.head.hostHash, undefined);
});

/** What a child whose own settings say on finds in the record that `write` left. */
function ownerSays(
  t: TestContext,
  record: Partial<BootstrapRecord> | undefined,
  runId = RUN_ID,
): boolean | undefined {
  const w = storeWorkspace(ON);
  t.after(w.cleanup);
  const mailbox = w.store.locate("scope-session", "worker");
  if (record) w.store.writeBootstrap(mailbox, { ...bootstrap(), ...record });
  return ownerTraceSettings({
    dataRoot: w.dir,
    mailbox,
    runId,
    settings: ON,
    clock: w.clock,
  })?.trace.enabled;
}

test("a child records by its owner's settings alone; without a usable record of its run it does not", (t) => {
  assert.equal(ownerSays(t, { settings: { trace: { enabled: true } } }), true);
  assert.equal(ownerSays(t, { settings: { trace: { enabled: false } } }), false);
  assert.equal(ownerSays(t, { settings: {} }), false, "an owner that does not know the setting");
  assert.equal(ownerSays(t, undefined), undefined, "missing");
  assert.equal(ownerSays(t, { settings: { trace: { enabled: "yes" } } }), undefined, "invalid");
  const other = "22222222-2222-4222-8222-222222222222";
  assert.equal(ownerSays(t, { settings: { trace: { enabled: true } } }, other), undefined);
});

test("a mailbox outside the data root means off", (t) => {
  const w = storeWorkspace(ON);
  t.after(w.cleanup);
  const mailbox = join(w.dir, "elsewhere", "x");
  assert.equal(
    ownerTraceSettings({ dataRoot: w.dir, mailbox, runId: RUN_ID, settings: ON, clock: w.clock }),
    undefined,
  );
  assert.equal(existsSync(mailbox), false);
});
