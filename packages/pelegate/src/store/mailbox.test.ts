// Behavior oracles ported from pi-herdsman extension/mailbox.test.ts (workspaceId -> scopeId,
// paneId -> terminalId, per-kind files -> sequence-numbered records), plus the kind-registry,
// dedupe, ordering and retention contracts of pelegate.

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Type } from "typebox";
import type { AnyKindDef } from "../kinds/contract.ts";
import { KINDS } from "../kinds/registry.ts";
// pelegate-real-time: for the one fs.watch test below, whose subject is a real fs event; its 60 s fallback poll is longer than the test timeout, so only the event can pass it
import { createNodeClock } from "../adapters/node-clock.ts";
import {
  agentState,
  bootstrap,
  failReads,
  request,
  result,
  settingsWith,
  startupReady,
  storeWorkspace,
  uuid,
  type StoreWorkspace,
} from "../../test/support/store-fixtures.ts";
import type { RejectedRecord } from "../ports/store.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { claimProcessLock, lockQueuePath } from "./lock.ts";
import { FileMailboxStore, MailboxError, mailboxSequenceLockPath } from "./mailbox.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { MAILBOX_DIR_LENGTH } from "./paths.ts";
import { waitFor } from "../../test/support/wait.ts";

let ws: StoreWorkspace;
beforeEach(() => {
  ws = storeWorkspace();
});
afterEach(() => ws.cleanup());

const box = () => ws.store.locate("scope-session", "worker");

function assertMailboxError(fn: () => unknown, code: string, ...fragments: (string | RegExp)[]) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof MailboxError, String(error));
    assert.equal(error.code, code);
    for (const fragment of fragments) assert.match(error.message, fragment as RegExp);
    return true;
  });
}

/** `assertMailboxError` for an async call: it must reject with a MailboxError of that code. */
async function assertMailboxRejects(
  fn: () => Promise<unknown>,
  code: string,
  ...fragments: (string | RegExp)[]
) {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof MailboxError, String(error));
    assert.equal(error.code, code);
    for (const fragment of fragments) assert.match(error.message, fragment as RegExp);
    return true;
  });
}

// -- addressing ---------------------------------------------------------------------------

// #279: a journal notice names a mailbox by its directory name; the watcher keys mailboxes by the id
// `locate` and `scan` return. Mutation tried: no name check (a traversal resolves). Fails below.
test("mailboxNamed returns the id locate gives for a 32-hex name, and nothing for any other name", () => {
  const id = ws.store.locate("scope-session", "worker");
  assert.equal(ws.store.mailboxNamed(basename(id)), id);
  for (const name of ["", "..", "../peers", `${basename(id)}x`, basename(id).toUpperCase()])
    assert.equal(ws.store.mailboxNamed(name), undefined, JSON.stringify(name));
});

test("locate is sha256(scopeId NUL label) sliced to the protocol length, and creates nothing", () => {
  const expected = createHash("sha256")
    .update("scope-session\0worker")
    .digest("hex")
    .slice(0, MAILBOX_DIR_LENGTH);
  assert.equal(box(), join(ws.mailboxRoot, expected));
  assert.equal(existsSync(ws.mailboxRoot), false);
});

test("scope and label both separate mailboxes (negative control: the NUL stops ambiguity)", () => {
  const dirs = new Set([
    ws.store.locate("scope-a", "worker"),
    ws.store.locate("scope-b", "worker"),
    ws.store.locate("scope-a", "other"),
    ws.store.locate("scope-", "aworker"),
  ]);
  assert.equal(dirs.size, 4);
});

test("peerInbox names a directory under the peers root and refuses path characters", () => {
  assert.equal(ws.store.peerInbox("sess-1"), join(ws.peersRoot, "sess-1"));
  assertMailboxError(() => ws.store.peerInbox("../escape"), "PATH_UNMANAGED", /pi session id/);
  assertMailboxError(() => ws.store.peerInbox(""), "PATH_UNMANAGED");
});

test("operations refuse a path outside the mailbox and peers roots", () => {
  assertMailboxError(() => ws.store.remove(ws.dir), "PATH_UNMANAGED", /locate\(\)/);
  assertMailboxError(() => ws.store.claim(join(ws.dir, "elsewhere")), "PATH_UNMANAGED");
});

// -- state, startup, bootstrap -------------------------------------------------------------

test("state, startup and bootstrap round-trip; missing files read as undefined", () => {
  assert.equal(ws.store.readState(box()), undefined);
  assert.equal(ws.store.readStartup(box()), undefined);
  assert.equal(ws.store.readBootstrap(box()), undefined);
  const state = agentState({ terminalId: "t7", pendingAskId: uuid(9), activeRequestId: uuid(2) });
  ws.store.writeState(box(), state);
  ws.store.writeStartup(box(), startupReady());
  ws.store.writeBootstrap(box(), bootstrap());
  assert.deepEqual(ws.store.readState(box()), state);
  assert.deepEqual(ws.store.readStartup(box()), startupReady());
  assert.deepEqual(ws.store.readBootstrap(box()), bootstrap());
});

test("a failed startup outcome carries its stage and error", () => {
  const failed = {
    ...startupReady(),
    status: "failed" as const,
    stage: "bootstrap" as const,
    error: "bad settings",
  };
  ws.store.writeStartup(box(), failed);
  assert.deepEqual(ws.store.readStartup(box()), failed);
});

test("an invalid state is rejected on write with the offending field named", () => {
  assertMailboxError(
    () => ws.store.writeState(box(), agentState({ lifecycle: "bogus" as never })),
    "RECORD_INVALID",
    /lifecycle|\/lifecycle/,
    /fix the field/,
  );
  assertMailboxError(
    () => ws.store.writeState(box(), { ...agentState(), extra: 1 } as never),
    "RECORD_INVALID",
  );
  assert.equal(ws.store.readState(box()), undefined);
});

test("a state with usage round-trips; a negative or partial usage is rejected", () => {
  const usage = { input: 8, output: 769, cacheRead: 51000, cacheWrite: 26000, cost: 0.157 };
  ws.store.writeState(box(), agentState({ usage }));
  assert.deepEqual(ws.store.readState(box())?.usage, usage);
  assertMailboxError(
    () => ws.store.writeState(box(), agentState({ usage: { ...usage, input: -1 } })),
    "RECORD_INVALID",
    /usage/,
  );
  assertMailboxError(
    () => ws.store.writeState(box(), agentState({ usage: { input: 1 } as never })),
    "RECORD_INVALID",
  );
  assert.deepEqual(ws.store.readState(box())?.usage, usage, "the rejected writes changed nothing");
});

test("a corrupt state.json fails the read naming the file and the action", () => {
  ws.store.writeState(box(), agentState());
  writeFileSync(join(box(), "state.json"), "{not json");
  assertMailboxError(() => ws.store.readState(box()), "FILE_CORRUPT", /state\.json/, /stop_agent/);
  writeFileSync(join(box(), "state.json"), JSON.stringify({ version: 1 }));
  assertMailboxError(() => ws.store.readState(box()), "FILE_CORRUPT", /state\.json/, /stop_agent/);
});

// -- tolerant reads (#101) ------------------------------------------------------------------

test("a state.json with an unknown extra field reads cleanly through readState and scan", () => {
  ws.store.writeState(box(), agentState());
  const file = join(box(), "state.json");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, harness: "freehand" }));
  assert.equal(ws.store.readState(box())?.label, "worker");
  const scanned = ws.store.scan();
  assert.deepEqual(scanned.issues, []);
  assert.equal(scanned.entries.length, 1);
});

test("an unknown field nested in a known object is ignored too", () => {
  const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.1, reasoning: 9 };
  ws.store.writeState(box(), agentState());
  const file = join(box(), "state.json");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, usage }));
  assert.equal(ws.store.readState(box())?.usage?.input, 1);
});

test("a wrong-typed or missing known field is still corrupt despite tolerance (negative control)", () => {
  ws.store.writeState(box(), agentState());
  const file = join(box(), "state.json");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, harness: "freehand", depth: "one" }));
  assertMailboxError(() => ws.store.readState(box()), "FILE_CORRUPT", /depth/);
  const { runId: _runId, ...withoutRunId } = onDisk;
  writeFileSync(file, JSON.stringify({ ...withoutRunId, harness: "freehand" }));
  assertMailboxError(() => ws.store.readState(box()), "FILE_CORRUPT", /runId/);
  assert.equal(ws.store.scan().issues.length, 1);
});

test("a record with an unknown extra field is read by list and not quarantined", async () => {
  await ws.store.append(box(), "request", request(1));
  const file = toChild(1);
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, priority: "high" }));
  const rejected: RejectedRecord[] = [];
  const out = ws.store.list(box(), ["request"], { onInvalid: (r) => rejected.push(r) });
  assert.equal(out.length, 1);
  assert.deepEqual(rejected, []);
});

test("a carried extra that would exceed stateLimitBytes is dropped with a warning, not a failed write", () => {
  const logger = new CapturingLogger();
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => ws.settings,
    clock: ws.clock,
    logger,
  });
  const limit = ws.settings.mailbox.stateLimitBytes;
  store.writeState(box(), agentState());
  const file = join(box(), "state.json");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, big: "x".repeat(limit) }));
  store.writeState(box(), agentState({ lifecycle: "settled" }));
  const after = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(after.lifecycle, "settled");
  assert.equal("big" in after, false);
  assert.equal(logger.at("warn").filter((l) => /newer pelegate build/.test(l.message)).length, 1);
});

test("a listed record carries no unknown field", async () => {
  await ws.store.append(box(), "request", request(1));
  const file = toChild(1);
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, priority: "high" }));
  const [record] = ws.store.list(box(), ["request"]);
  assert.equal("priority" in record!.record, false);
});

test("a record with a wrong-typed known field is still quarantined (negative control)", async () => {
  await ws.store.append(box(), "request", request(1));
  const file = toChild(1);
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, priority: "high", runId: 5 }));
  const rejected: RejectedRecord[] = [];
  assert.equal(ws.store.list(box(), ["request"], { onInvalid: (r) => rejected.push(r) }).length, 0);
  assert.equal(rejected.length, 1);
});

test("bootstrap and startup with unknown fields read, then round-trip through the strict writers", () => {
  ws.store.writeBootstrap(box(), bootstrap());
  ws.store.writeStartup(box(), startupReady());
  for (const [name, extra] of [
    ["bootstrap.json", { harness: "freehand" }],
    ["startup.json", { harness: "freehand" }],
  ] as const) {
    const file = join(box(), name);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...extra }));
  }
  const b = ws.store.readBootstrap(box())!;
  const o = ws.store.readStartup(box())!;
  ws.store.writeBootstrap(box(), b);
  ws.store.writeStartup(box(), o);
  assert.deepEqual(ws.store.readBootstrap(box()), bootstrap());
});

test("unknown state fields named like Object.prototype members are carried over", () => {
  ws.store.writeState(box(), agentState());
  const file = join(box(), "state.json");
  const raw = readFileSync(file, "utf8").replace(/}$/, ',"constructor":"x","toString":"y"}');
  writeFileSync(file, raw);
  ws.store.writeState(box(), ws.store.readState(box())!);
  const after = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(after.constructor, "x");
  assert.equal(after.toString, "y");
});

test("writeState carries a newer build's unknown fields over; writers stay strict", () => {
  ws.store.writeState(box(), agentState());
  const file = join(box(), "state.json");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, harness: "freehand" }));
  const state = ws.store.readState(box())!;
  ws.store.writeState(box(), { ...state, lifecycle: "settled" });
  const after = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(after.harness, "freehand");
  assert.equal(after.lifecycle, "settled");
  // This build still refuses to emit an unknown field itself.
  assertMailboxError(
    () => ws.store.writeState(box(), { ...state, other: 1 } as never),
    "RECORD_INVALID",
  );
});

test("state over mailbox.stateLimitBytes is refused on write and on read", () => {
  const small = storeWorkspace(settingsWith({ mailbox: { stateLimitBytes: 4096 } }));
  try {
    const mb = small.store.locate("scope-session", "worker");
    assertMailboxError(
      () => small.store.writeState(mb, agentState({ cwd: "x".repeat(5000) })),
      "RECORD_TOO_LARGE",
      /mailbox\.stateLimitBytes/,
      /shrink the content or raise/,
    );
    small.store.writeState(mb, agentState({ cwd: "x".repeat(1000) }));
    writeFileSync(join(mb, "state.json"), JSON.stringify(agentState({ cwd: "x".repeat(5000) })));
    assertMailboxError(() => small.store.readState(mb), "RECORD_TOO_LARGE", /state\.json/);
  } finally {
    small.cleanup();
  }
});

// -- records -------------------------------------------------------------------------------

test("append assigns monotonic sequence numbers shared by kinds that travel the same way", async () => {
  const req = request(1);
  const a = await ws.store.append(box(), "request", req);
  const b = await ws.store.append(box(), "steer", {
    ...request(2),
    kind: "steer",
    requestId: req.id,
    text: "left",
  } as never);
  const c = await ws.store.append(box(), "request", request(3));
  assert.deepEqual([a.seq, b.seq, c.seq], [1, 2, 3]);
  const names = readdirSync(join(box(), "to-child"))
    .filter((n) => n.endsWith(".json"))
    .sort();
  assert.deepEqual(names, [
    `000000000001-request-${uuid(1)}.json`,
    `000000000002-steer-${uuid(2)}.json`,
    `000000000003-request-${uuid(3)}.json`,
  ]);
  // The other direction numbers independently.
  const r = await ws.store.append(box(), "result", result(4, req.id));
  assert.equal(r.seq, 1);
  assert.ok(existsSync(join(box(), "to-owner", `000000000001-result-${uuid(4)}.json`)));
});

test("list returns records in sequence order and honors kinds and afterSeq", async () => {
  await ws.store.append(box(), "request", request(1));
  await ws.store.append(box(), "steer", {
    ...request(2),
    kind: "steer",
    requestId: uuid(1),
    text: "s",
  } as never);
  await ws.store.append(box(), "request", request(3));
  assert.deepEqual(
    ws.store.list(box(), ["request", "steer"]).map((s) => s.seq),
    [1, 2, 3],
  );
  assert.deepEqual(
    ws.store.list(box(), ["request"]).map((s) => s.record.id),
    [uuid(1), uuid(3)],
  );
  assert.deepEqual(
    ws.store.list(box(), ["request", "steer"], { afterSeq: 1 }).map((s) => s.seq),
    [2, 3],
  );
  assert.deepEqual(ws.store.list(box(), ["request"], { afterSeq: 3 }), []);
  assert.deepEqual(ws.store.list(ws.store.locate("scope-session", "nobody"), ["request"]), []);
  assert.deepEqual(ws.store.list(box(), ["result"]), []);
});

test("sequence numbers never repeat after a record is deleted", async () => {
  await ws.store.append(box(), "request", request(1));
  const second = await ws.store.append(box(), "request", request(2));
  ws.store.delete(box(), "request", uuid(2));
  ws.store.delete(box(), "request", uuid(1));
  assert.deepEqual(ws.store.list(box(), ["request"]), []);
  assert.equal((await ws.store.append(box(), "request", request(3))).seq, second.seq + 1);
});

test("read finds a record by id and delete tolerates a missing one", async () => {
  await ws.store.append(box(), "request", request(1));
  assert.equal(ws.store.read(box(), "request", uuid(1))?.record.text, "task 1");
  assert.equal(ws.store.read(box(), "request", uuid(5)), undefined);
  ws.store.delete(box(), "request", uuid(5));
  ws.store.delete(box(), "request", uuid(1));
  assert.equal(ws.store.read(box(), "request", uuid(1)), undefined);
});

test("re-appending the same id returns the stored record without a new file", async () => {
  const first = await ws.store.append(box(), "request", request(1));
  const again = await ws.store.append(box(), "request", request(1));
  assert.equal(again.seq, first.seq);
  assert.equal(ws.store.list(box(), ["request"]).length, 1);
});

test("a record that fails its kind schema is rejected before anything is written", async () => {
  await assertMailboxRejects(
    () => ws.store.append(box(), "request", { ...request(1), text: "" }),
    "RECORD_INVALID",
    /request record/,
    /fix the field/,
  );
  await assertMailboxRejects(
    () => ws.store.append(box(), "request", { ...request(1), id: "not-a-uuid" }),
    "RECORD_INVALID",
  );
  assert.deepEqual(ws.store.list(box(), ["request"]), []);
});

test("an unregistered kind is rejected naming the registry", async () => {
  await assertMailboxRejects(
    () => ws.store.append(box(), "nope" as never, request(1) as never),
    "UNKNOWN_KIND",
    /kind registry/,
    /src\/kinds\/registry\.ts/,
  );
});

test("an oversize record is rejected with cause and action, and an at-limit one is kept", async () => {
  const limit = 65536;
  const tight = storeWorkspace(
    settingsWith({ mailbox: { protocolLimitBytes: limit, payloadLimitBytes: 1024 } }),
  );
  try {
    const mb = tight.store.locate("scope-session", "worker");
    // Body over mailbox.payloadLimitBytes.
    await assertMailboxRejects(
      () => tight.store.append(mb, "request", request(1, "x".repeat(2000))),
      "RECORD_TOO_LARGE",
      /mailbox\.payloadLimitBytes/,
      /limit of 1024/,
      /shorten the message or move content into an attachment/,
    );
    // Whole record over mailbox.protocolLimitBytes, with a small body.
    const big = {
      ...request(2),
      attachments: [
        {
          type: "inline" as const,
          name: "a.txt",
          sha256: "a".repeat(64),
          content: "y".repeat(limit),
        },
      ],
    };
    await assertMailboxRejects(
      () => tight.store.append(mb, "request", big),
      "RECORD_TOO_LARGE",
      /mailbox\.protocolLimitBytes/,
      /limit of 65536/,
    );
    assert.deepEqual(tight.store.list(mb, ["request"]), []);
    // Negative control: a body exactly at the limit is accepted.
    await tight.store.append(mb, "request", request(3, "z".repeat(1024)));
    assert.equal(tight.store.list(mb, ["request"]).length, 1);
  } finally {
    tight.cleanup();
  }
});

test("a corrupt record file fails list naming the file; deleting it unblocks the mailbox", async () => {
  await ws.store.append(box(), "request", request(1));
  const file = join(box(), "to-child", `000000000001-request-${uuid(1)}.json`);
  writeFileSync(file, "{broken");
  assertMailboxError(
    () => ws.store.list(box(), ["request"]),
    "FILE_CORRUPT",
    /000000000001-request/,
    /stop_agent/,
  );
  ws.store.delete(box(), "request", uuid(1));
  assert.deepEqual(ws.store.list(box(), ["request"]), []);
});

test("an unreadable record's error keeps cause and action as fields and its message unchanged", async () => {
  await ws.store.append(box(), "request", request(1));
  writeFileSync(toChild(1), "{broken");
  let caught: unknown;
  try {
    ws.store.list(box(), ["request"]);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof MailboxError);
  assert.match(caught.reason ?? "", /not valid JSON/);
  assert.doesNotMatch(caught.reason ?? "", /stop_agent/);
  assert.equal(caught.action, "remove the mailbox with stop_agent");
  assert.equal(caught.message, `${caught.reason}; ${caught.action}`);
  // A write-side error built from one sentence has neither field (negative control).
  try {
    await ws.store.append(box(), "request", { version: 1 } as never);
  } catch (error) {
    assert.ok(error instanceof MailboxError);
    assert.equal(error.reason, undefined);
    assert.equal(error.action, undefined);
  }
});

// -- quarantine: list with onInvalid --------------------------------------------------------

const toChild = (n: number) => join(box(), "to-child", `00000000000${n}-request-${uuid(n)}.json`);

test("list with onInvalid quarantines a corrupt record into rejected/, reports it and goes on", async () => {
  for (const n of [1, 2, 3]) await ws.store.append(box(), "request", request(n));
  writeFileSync(toChild(2), "{broken");
  const rejected: RejectedRecord[] = [];
  const out = ws.store.list(box(), ["request"], {
    onInvalid: (r) => rejected.push(r),
  });
  assert.deepEqual(
    out.map((r) => r.seq),
    [1, 3],
  );
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]!.kind, "request");
  assert.equal(rejected[0]!.file, `000000000002-request-${uuid(2)}.json`);
  assert.equal(rejected[0]!.seq, 2);
  assert.match(rejected[0]!.cause, /not valid JSON/);
  assert.doesNotMatch(rejected[0]!.cause, /stop_agent/);
  assert.equal(rejected[0]!.quarantinedTo, join(box(), "rejected", rejected[0]!.file));
  assert.equal(readFileSync(rejected[0]!.quarantinedTo, "utf8"), "{broken");
  assert.equal(
    existsSync(toChild(2)),
    false,
    "moved out of the kind directory, not skipped in place",
  );
  assert.equal(statSync(join(box(), "rejected")).mode & 0o777, 0o700);
  // Quarantined once: a second list reports nothing and still returns the good records.
  const again: RejectedRecord[] = [];
  assert.equal(ws.store.list(box(), ["request"], { onInvalid: (r) => again.push(r) }).length, 2);
  assert.deepEqual(again, []);
});

test("list quarantines a schema-invalid and an over-limit record the same way", async () => {
  const tight = storeWorkspace(settingsWith({ mailbox: { protocolLimitBytes: 4096 } }));
  try {
    const mb = tight.store.locate("scope-session", "worker");
    for (const n of [1, 2, 3]) await tight.store.append(mb, "request", request(n));
    const file = (n: number) => join(mb, "to-child", `00000000000${n}-request-${uuid(n)}.json`);
    writeFileSync(file(1), JSON.stringify({ version: 1 }));
    writeFileSync(file(2), JSON.stringify(request(2, "x".repeat(5000))));
    const rejected: RejectedRecord[] = [];
    const out = tight.store.list(mb, ["request"], {
      onInvalid: (r) => rejected.push(r),
    });
    assert.deepEqual(
      out.map((r) => r.seq),
      [3],
    );
    assert.deepEqual(
      rejected.map((r) => r.seq),
      [1, 2],
    );
    assert.match(rejected[0]!.cause, /schema/);
    assert.match(rejected[1]!.cause, /limit/);
    assert.match(rejected[1]!.cause, /quarantined permanently/);
    assert.match(
      rejected[1]!.cause,
      /raise mailbox\.protocolLimitBytes and move the file back from rejected\/, then restart pi \(or \/reload\)/,
    );
    assert.doesNotMatch(
      rejected[0]!.cause,
      /stop_agent|permanently/,
      "only a too-large record says so",
    );
    const kept = readdirSync(join(mb, "rejected"));
    assert.equal(kept.filter((name) => name.endsWith(".json")).length, 2);
    assert.equal(kept.filter((name) => name.endsWith(".json.unreported")).length, 2);
  } finally {
    tight.cleanup();
  }
});

test("a rejected name clash gets a unique suffix and keeps both files", async () => {
  await ws.store.append(box(), "request", request(1));
  mkdirSync(join(box(), "rejected"), { recursive: true });
  const name = `000000000001-request-${uuid(1)}.json`;
  writeFileSync(join(box(), "rejected", name), "older");
  writeFileSync(toChild(1), "{broken");
  const rejected: RejectedRecord[] = [];
  ws.store.list(box(), ["request"], { onInvalid: (r) => rejected.push(r) });
  assert.notEqual(rejected[0]!.quarantinedTo, join(box(), "rejected", name));
  assert.equal(readFileSync(join(box(), "rejected", name), "utf8"), "older");
  assert.equal(readFileSync(rejected[0]!.quarantinedTo, "utf8"), "{broken");
});

test("rejected/ is ignored by list, sequence numbering, watch and scan, and removed with the mailbox", async () => {
  ws.store.writeState(box(), agentState({ lifecycle: "settled" }));
  await ws.store.append(box(), "request", request(1));
  writeFileSync(toChild(1), "{broken");
  ws.store.list(box(), ["request"], { onInvalid: () => {} });
  // Sequence numbers are never reused: the next record is 2, not 1.
  assert.equal((await ws.store.append(box(), "request", request(2))).seq, 2);
  assert.deepEqual(
    ws.store.list(box(), ["request"]).map((r) => r.seq),
    [2],
  );
  assert.equal(ws.store.scan().entries.length, 1);
  assert.equal(ws.store.scan().issues.length, 0);
  ws.store.remove(box());
  assert.equal(existsSync(box()), false);
});

test("watch does not fire for a change inside rejected/ alone", () => {
  ws.store.writeState(box(), agentState());
  mkdirSync(join(box(), "rejected"));
  let calls = 0;
  const stop = ws.store.watch(box(), () => calls++);
  try {
    writeFileSync(join(box(), "rejected", "x.json"), "x");
    ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs * 3);
    assert.equal(calls, 0);
    // Negative control: a change next to it is seen.
    ws.store.writeState(box(), agentState({ lifecycle: "settled" }));
    ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs * 3);
    assert.ok(calls > 0);
  } finally {
    stop();
  }
});

test("reset clears rejected/ along with the records", async () => {
  await ws.store.append(box(), "request", request(1));
  writeFileSync(toChild(1), "{broken");
  ws.store.list(box(), ["request"], { onInvalid: () => {} });
  assert.equal(existsSync(join(box(), "rejected")), true);
  ws.store.reset(box());
  assert.equal(existsSync(join(box(), "rejected")), false);
});

test("collect removes a mailbox holding rejected/ records", async () => {
  ws.store.writeState(box(), agentState({ lifecycle: "settled", updatedAt: 1 }));
  await ws.store.append(box(), "request", request(1));
  writeFileSync(toChild(1), "{broken");
  ws.store.list(box(), ["request"], { onInvalid: () => {} });
  assert.deepEqual(ws.store.collect(Date.now()).removed, [box()]);
  assert.equal(existsSync(box()), false);
});

test("when the quarantine cannot be created, onInvalid is not called and list throws naming the action", async () => {
  await ws.store.append(box(), "request", request(1));
  writeFileSync(toChild(1), "{broken");
  writeFileSync(join(box(), "rejected"), "a file where the directory belongs");
  let called = false;
  assertMailboxError(
    () => ws.store.list(box(), ["request"], { onInvalid: () => (called = true) }),
    "FILE_CORRUPT",
    /could not be moved/,
    /fix the permissions|delete the file/,
  );
  assert.equal(called, false);
  assert.equal(existsSync(toChild(1)), true, "the file stays where it was");
});

test("temp files and unrelated files are ignored by list", async () => {
  await ws.store.append(box(), "request", request(1));
  writeFileSync(join(box(), "to-child", ".000000000002-request.json.tmp"), "x");
  writeFileSync(join(box(), "to-child", "notes.txt"), "x");
  assert.equal(ws.store.list(box(), ["request"]).length, 1);
});

// -- the registry drives the layout ---------------------------------------------------------

test("a synthetic kind registered at construction round-trips with no store change", async () => {
  const SyntheticSchema = Type.Object(
    {
      version: Type.Literal(1),
      id: Type.String(),
      label: Type.String(),
      kind: Type.Literal("synthetic"),
      note: Type.String(),
    },
    { additionalProperties: false },
  );
  const synthetic = {
    name: "synthetic",
    schema: SyntheticSchema,
    storage: {
      directory: "to-moon",
      prefix: "synthetic-note",
      sizeLimitKey: "mailbox.startupLimitBytes",
    },
    delivery: {
      recipient: "peer",
      injection: "notify",
      dedupeById: true,
      ack: "none",
      retention: "processed",
      wake: true,
    },
  } as unknown as AnyKindDef;
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: [...KINDS, synthetic],
    settings: () => ws.settings,
    clock: ws.clock,
  });
  const record = {
    version: 1,
    id: uuid(77),
    label: "worker",
    kind: "synthetic",
    note: "hello",
  };
  const stored = await store.append(box(), "synthetic" as never, record as never);
  assert.equal(stored.seq, 1);
  assert.ok(existsSync(join(box(), "to-moon", `000000000001-synthetic-note-${uuid(77)}.json`)));
  assert.deepEqual(store.list(box(), ["synthetic" as never]), [{ seq: 1, record }]);
  assert.deepEqual(store.read(box(), "synthetic" as never, uuid(77)), { seq: 1, record });
  // Its size limit key is honored: startupLimitBytes defaults to 2048 bytes.
  await assertMailboxRejects(
    () =>
      store.append(
        box(),
        "synthetic" as never,
        { ...record, id: uuid(78), note: "n".repeat(3000) } as never,
      ),
    "RECORD_TOO_LARGE",
    /mailbox\.startupLimitBytes/,
  );
  store.delete(box(), "synthetic" as never, uuid(77));
  assert.deepEqual(store.list(box(), ["synthetic" as never]), []);
  // The default store (without the kind) refuses it: the registry is the only source.
  assertMailboxError(() => ws.store.list(box(), ["synthetic" as never]), "UNKNOWN_KIND");
});

test("two kinds sharing a prefix, or one kind registered twice, are refused at construction", () => {
  const options = {
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    settings: () => ws.settings,
    clock: ws.clock,
  };
  const dup = KINDS[0]!;
  assert.throws(() => new FileMailboxStore({ ...options, kinds: [dup, dup] }), /registered twice/);
  const clash = { ...KINDS[1]!, storage: { ...KINDS[1]!.storage, prefix: dup.storage.prefix } };
  assert.throws(
    () => new FileMailboxStore({ ...options, kinds: [dup, clash as AnyKindDef] }),
    /share the filename prefix/,
  );
});

// -- dedupe (A9) ----------------------------------------------------------------------------

test("markProcessed makes isProcessed true for that side and id only", async () => {
  assert.equal(ws.store.isProcessed(box(), "child", uuid(1)), false);
  await ws.store.markProcessed(box(), "child", uuid(1));
  assert.equal(ws.store.isProcessed(box(), "child", uuid(1)), true);
  assert.equal(ws.store.isProcessed(box(), "child", uuid(2)), false);
  assert.equal(ws.store.isProcessed(box(), "owner", uuid(1)), false);
  await ws.store.markProcessed(box(), "child", uuid(1));
  assert.equal(readdirSync(box()).filter((n) => n.startsWith("processed-")).length, 1);
});

test("processed ids are durable across store instances and a redelivered record is recognised", async () => {
  await ws.store.append(box(), "request", request(1));
  await ws.store.markProcessed(box(), "child", uuid(1));
  const reopened = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => ws.settings,
    clock: ws.clock,
  });
  const redelivered = reopened
    .list(box(), ["request"])
    .filter((s) => !reopened.isProcessed(box(), "child", s.record.id));
  assert.deepEqual(redelivered, []);
});

test("the processed set forgets the oldest ids beyond mailbox.processedIdLimit", async () => {
  const small = storeWorkspace(settingsWith({ mailbox: { processedIdLimit: 64 } }));
  try {
    const mb = small.store.locate("scope-session", "worker");
    for (let i = 1; i <= 66; i++) await small.store.markProcessed(mb, "owner", uuid(i));
    assert.equal(small.store.isProcessed(mb, "owner", uuid(1)), false);
    assert.equal(small.store.isProcessed(mb, "owner", uuid(2)), false);
    assert.equal(small.store.isProcessed(mb, "owner", uuid(3)), true);
    assert.equal(small.store.isProcessed(mb, "owner", uuid(66)), true);
  } finally {
    small.cleanup();
  }
});

// -- claim, reset, remove --------------------------------------------------------------------

test("claim is exclusive with a code, and a released claim can be retaken", () => {
  const release = ws.store.claim(box());
  assertMailboxError(
    () => ws.store.claim(box()),
    "MAILBOX_CLAIM_OCCUPIED",
    /claimed by a live process/,
  );
  release();
  ws.store.claim(box())();
});

test("reset removes records and state files but keeps the claim and the sequence counter", async () => {
  const release = ws.store.claim(box());
  ws.store.writeState(box(), agentState());
  ws.store.writeStartup(box(), startupReady());
  ws.store.writeBootstrap(box(), bootstrap());
  await ws.store.append(box(), "request", request(1));
  await ws.store.append(box(), "result", result(2, uuid(1)));
  await ws.store.markProcessed(box(), "child", uuid(1));
  ws.store.reset(box());
  assert.equal(ws.store.readState(box()), undefined);
  assert.equal(ws.store.readStartup(box()), undefined);
  assert.equal(ws.store.readBootstrap(box()), undefined);
  assert.deepEqual(ws.store.list(box(), ["request", "result"]), []);
  assert.equal(ws.store.isProcessed(box(), "child", uuid(1)), false);
  assertMailboxError(() => ws.store.claim(box()), "MAILBOX_CLAIM_OCCUPIED");
  assert.equal((await ws.store.append(box(), "request", request(3))).seq, 2);
  release();
});

test("remove deletes the whole mailbox and tolerates a missing one", async () => {
  ws.store.writeState(box(), agentState());
  await ws.store.append(box(), "request", request(1));
  ws.store.remove(box());
  assert.equal(existsSync(box()), false);
  ws.store.remove(box());
});

// -- scan -----------------------------------------------------------------------------------

test("scan lists readable states, filters by scope, and reports unreadable ones as issues", () => {
  const a = ws.store.locate("scope-a", "one");
  const b = ws.store.locate("scope-b", "two");
  const bad = ws.store.locate("scope-a", "broken");
  ws.store.writeState(a, agentState({ scopeId: "scope-a", label: "one" }));
  ws.store.writeState(b, agentState({ scopeId: "scope-b", label: "two" }));
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "state.json"), "{nope");
  mkdirSync(join(ws.mailboxRoot, "not-a-mailbox"));
  mkdirSync(ws.store.locate("scope-a", "empty"), { recursive: true });

  const all = ws.store.scan();
  assert.deepEqual(all.entries.map((e) => e.mailbox).sort(), [a, b].sort());
  assert.equal(all.issues.length, 1);
  assert.equal(all.issues[0]!.mailbox, bad);
  assert.match(all.issues[0]!.message, /state\.json/);
  assert.match(all.issues[0]!.message, /stop_agent/);

  assert.deepEqual(
    ws.store.scan("scope-a").entries.map((e) => e.mailbox),
    [a],
  );
  assert.deepEqual(ws.store.scan("scope-zzz").entries, []);
});

test("scan of a root that does not exist is empty, and issues are capped by mailbox.issueLimit", () => {
  assert.deepEqual(ws.store.scan(), { entries: [], issues: [] });
  const capped = storeWorkspace(settingsWith({ mailbox: { issueLimit: 2 } }));
  try {
    for (const label of ["a", "b", "c", "d"]) {
      const mb = capped.store.locate("s", label);
      mkdirSync(mb, { recursive: true });
      writeFileSync(join(mb, "state.json"), "{");
    }
    assert.equal(capped.store.scan().issues.length, 2);
  } finally {
    capped.cleanup();
  }
});

// -- retention GC ---------------------------------------------------------------------------

test("collect removes settled and exited mailboxes older than the cutoff and keeps the rest", async () => {
  const retention = ws.settings.mailbox.retentionMs;
  const now = ws.clock.now();
  const cases: Record<string, Parameters<typeof agentState>[0]> = {
    oldSettled: { lifecycle: "settled", updatedAt: now - retention - 1 },
    oldExited: { lifecycle: "exited", updatedAt: now - retention - 1 },
    oldRunning: { lifecycle: "running", updatedAt: now - retention - 1 },
    oldAwaiting: { lifecycle: "awaiting-owner", updatedAt: now - retention - 1 },
    freshSettled: { lifecycle: "settled", updatedAt: now - 1 },
  };
  const boxes: Record<string, string> = {};
  for (const [label, patch] of Object.entries(cases)) {
    boxes[label] = ws.store.locate("scope-session", label);
    ws.store.writeState(boxes[label], agentState({ label, ...patch }));
    await ws.store.append(boxes[label], "request", request(1));
  }
  const report = ws.store.collect(ws.store.retentionCutoff());
  assert.deepEqual(report.removed.sort(), [boxes.oldSettled, boxes.oldExited].sort());
  assert.deepEqual(report.issues, []);
  assert.equal(existsSync(boxes.oldSettled!), false);
  assert.equal(existsSync(boxes.oldExited!), false);
  for (const kept of ["oldRunning", "oldAwaiting", "freshSettled"])
    assert.equal(existsSync(boxes[kept]!), true, kept);
});

test("collect honors the clock: a mailbox becomes collectable once retention elapses", () => {
  const mb = box();
  ws.store.writeState(mb, agentState({ lifecycle: "settled", updatedAt: ws.clock.now() }));
  assert.deepEqual(ws.store.collect(ws.store.retentionCutoff()).removed, []);
  ws.clock.advance(ws.settings.mailbox.retentionMs + 1);
  assert.deepEqual(ws.store.collect(ws.store.retentionCutoff()).removed, [mb]);
});

test("collect leaves a mailbox whose startup claim is live", () => {
  const mb = box();
  ws.store.writeState(mb, agentState({ lifecycle: "settled", updatedAt: 1 }));
  const release = ws.store.claim(mb);
  assert.deepEqual(ws.store.collect(ws.clock.now()).removed, []);
  assert.equal(existsSync(mb), true);
  release();
  assert.deepEqual(ws.store.collect(ws.clock.now()).removed, [mb]);
});

test("collect retires while it still holds the claim, so a concurrent resume is refused", () => {
  const mb = box();
  ws.store.writeState(mb, agentState({ lifecycle: "settled", updatedAt: 1 }));
  const retire = ws.store.retire.bind(ws.store);
  let claimDuringRemove: string | undefined;
  ws.store.retire = (target) => {
    try {
      ws.store.claim(target)();
      claimDuringRemove = "claimable";
    } catch (error) {
      claimDuringRemove = error instanceof MailboxError ? error.code : String(error);
    }
    return retire(target);
  };
  const report = ws.store.collect(ws.clock.now());
  assert.deepEqual(report.removed, [mb]);
  assert.equal(claimDuringRemove, "MAILBOX_CLAIM_OCCUPIED");
  assert.equal(existsSync(mb), false);
});

// -- retention keeps undelivered results ---------------------------------------------------

function ownerMessageRecord(n: number) {
  const { outcome: _outcome, completedAt: _completedAt, ...envelope } = result(n, uuid(900));
  return { ...envelope, kind: "ownerMessage" as const, text: `note ${n}` };
}

/** A workspace whose processed set holds only 64 ids, with a settled mailbox far past retention. */
function retentionWorkspace(
  logger?: ConstructorParameters<typeof FileMailboxStore>[0]["logger"],
  probe?: () => void,
  issueLimit?: number,
) {
  const settings = settingsWith({
    mailbox: { processedIdLimit: 64, ...(issueLimit === undefined ? {} : { issueLimit }) },
  });
  const w = storeWorkspace(settings);
  const store = new FileMailboxStore({
    mailboxRoot: w.mailboxRoot,
    peersRoot: w.peersRoot,
    locksDir: w.locksDir,
    kinds: KINDS,
    settings: () => {
      probe?.();
      return settings;
    },
    clock: w.clock,
    ...(logger ? { logger } : {}),
  });
  const mb = store.locate("scope-session", "worker");
  store.writeState(mb, agentState({ lifecycle: "settled", updatedAt: 1 }));
  return { w, store, mb };
}

test("collect removes a mailbox whose processed result fell out of the processed window", async () => {
  const { w, store, mb } = retentionWorkspace();
  try {
    // 70 owner records, all processed in order: only the last 64 ids are remembered.
    for (let n = 1; n <= 69; n++) {
      await store.append(mb, "ownerMessage", ownerMessageRecord(n));
      await store.markProcessed(mb, "owner", uuid(n));
    }
    await store.append(mb, "result", result(70, uuid(900)));
    await store.markProcessed(mb, "owner", uuid(70));
    assert.equal(store.isProcessed(mb, "owner", uuid(1)), false, "the window really overflowed");
    const report = store.collect(w.clock.now());
    assert.deepEqual(report.removed, [mb]);
    assert.deepEqual(report.issues, []);
  } finally {
    w.cleanup();
  }
});

test("collect removes a mailbox whose old result id was forgotten and ignores owner messages", async () => {
  const { w, store, mb } = retentionWorkspace();
  try {
    await store.append(mb, "result", result(1, uuid(900)));
    await store.markProcessed(mb, "owner", uuid(1));
    for (let n = 2; n <= 70; n++) {
      await store.append(mb, "ownerMessage", ownerMessageRecord(n));
      await store.markProcessed(mb, "owner", uuid(n));
    }
    assert.equal(store.isProcessed(mb, "owner", uuid(1)), false);
    assert.deepEqual(store.collect(w.clock.now()).removed, [mb]);
  } finally {
    w.cleanup();
  }
});

test("collect keeps a mailbox with an unprocessed result and says why, once", async () => {
  const { w, store, mb } = retentionWorkspace();
  try {
    for (let n = 1; n <= 70; n++) {
      await store.append(mb, "ownerMessage", ownerMessageRecord(n));
      await store.markProcessed(mb, "owner", uuid(n));
    }
    await store.append(mb, "result", result(71, uuid(900)));
    const first = store.collect(w.clock.now());
    assert.deepEqual(first.removed, []);
    assert.equal(first.issues.length, 1);
    assert.equal(first.issues[0]!.mailbox, mb);
    assert.match(
      first.issues[0]!.message,
      /not processed.*resume the owner session.*delete the mailbox by hand/,
    );
    const second = store.collect(w.clock.now());
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.issues, [], "no repeated notice on the next sweep");
    await store.markProcessed(mb, "owner", uuid(71));
    assert.deepEqual(store.collect(w.clock.now()).removed, [mb]);
  } finally {
    w.cleanup();
  }
});

test("a kept mailbox whose notice hit the issue limit is reported on a later sweep", async () => {
  const { w, store, mb } = retentionWorkspace(undefined, undefined, 1);
  try {
    const other = store.locate("scope-session", "worker-two");
    store.writeState(other, agentState({ lifecycle: "settled", updatedAt: 1 }));
    for (const box of [mb, other]) {
      for (let n = 1; n <= 70; n++) {
        await store.append(box, "ownerMessage", ownerMessageRecord(n));
        await store.markProcessed(box, "owner", uuid(n));
      }
      await store.append(box, "result", result(71, uuid(900)));
    }
    const first = store.collect(w.clock.now());
    const second = store.collect(w.clock.now());
    assert.equal(first.issues.length, 1, "the second notice was dropped at the limit");
    assert.equal(second.issues.length, 1, "the dropped notice is reported on the next sweep");
    assert.deepEqual(
      [first.issues[0]!.mailbox, second.issues[0]!.mailbox].sort(),
      [mb, other].sort(),
    );
    assert.deepEqual(store.collect(w.clock.now()).issues, [], "each is reported once");
  } finally {
    w.cleanup();
  }
});

test("collect keeps an unprocessed result while the processed set has never overflowed", async () => {
  const { w, store, mb } = retentionWorkspace();
  try {
    await store.append(mb, "result", result(1, uuid(900)));
    await store.append(mb, "ownerMessage", ownerMessageRecord(2));
    await store.markProcessed(mb, "owner", uuid(2));
    assert.deepEqual(store.collect(w.clock.now()).removed, []);
    assert.equal(existsSync(mb), true);
  } finally {
    w.cleanup();
  }
});

test("collect reads record names, not record bodies: a damaged processed result does not block removal", async () => {
  const { w, store, mb } = retentionWorkspace();
  try {
    await store.append(mb, "result", result(1, uuid(900)));
    await store.markProcessed(mb, "owner", uuid(1));
    const file = join(mb, "to-owner", readdirSync(join(mb, "to-owner"))[0]!);
    writeFileSync(file, "{not json");
    const report = store.collect(w.clock.now());
    assert.deepEqual(report.removed, [mb]);
    assert.deepEqual(report.issues, []);
  } finally {
    w.cleanup();
  }
});

test("collect checks for unprocessed results while it holds the claim", async () => {
  let armed = false;
  let target = "";
  const held: boolean[] = [];
  const { w, store, mb } = retentionWorkspace(undefined, () => {
    if (!armed) return;
    armed = false; // claim() reads no settings, so this cannot recurse
    try {
      store.claim(target)();
      held.push(false);
    } catch (error) {
      held.push(error instanceof MailboxError && error.code === "MAILBOX_CLAIM_OCCUPIED");
    }
    armed = true;
  });
  try {
    await store.append(mb, "result", result(1, uuid(900)));
    await store.markProcessed(mb, "owner", uuid(1));
    target = mb;
    armed = true;
    assert.deepEqual(store.collect(w.clock.now()).removed, [mb]);
    armed = false;
    assert.ok(held.includes(true), `no settings read happened under the claim: ${held}`);
  } finally {
    w.cleanup();
  }
});

test("remove with stillDead checks under the sequence locks and removes only when it returns true", async () => {
  await ws.store.append(box(), "request", request(1));
  let lockedDuring: string[] = [];
  const vetoed = ws.store.remove(box(), () => {
    lockedDuring = readdirSync(ws.locksDir).filter((n) => n.startsWith("mailbox-seq-"));
    return false;
  });
  assert.equal(vetoed, false);
  assert.ok(
    lockedDuring.length >= 2,
    "the mailbox and its kind directories are locked during the check",
  );
  assert.equal(existsSync(box()), true, "a veto removes nothing");
  assert.equal(readdirSync(ws.locksDir).filter((n) => n.startsWith("mailbox-seq-")).length, 0);
  assert.equal(
    ws.store.remove(box(), () => true),
    true,
  );
  assert.equal(existsSync(box()), false);
  // Without stillDead, behavior is unchanged: removed, missing is fine.
  assert.equal(ws.store.remove(box()), true);
});

const seqLockOf = (directory: string) =>
  join(ws.locksDir, `mailbox-seq-${createHash("sha256").update(directory).digest("hex")}`);
const seqLocksLeft = () =>
  readdirSync(ws.locksDir).filter((n) => n.startsWith("mailbox-seq-") && !n.endsWith(".queue"));

test("mailboxSequenceLockPath and lockQueuePath name the lock and queue the store really uses", async () => {
  const slow = storeWorkspace(settingsWith({ lock: { assignmentWaitMs: 40 } }));
  try {
    const mb = slow.store.locate("scope-session", "worker");
    const lock = mailboxSequenceLockPath(slow.locksDir, join(mb, "to-child"));
    const release = claimProcessLock(lock);
    try {
      const pending = slow.store.append(mb, "request", request(1));
      await assert.rejects(
        pending,
        (e: unknown) => e instanceof MailboxError && e.code === "SEQ_LOCK_BUSY",
      );
      // The append found this lock busy and queued beside it: the helper path is the one it locked.
      assert.equal(lockQueuePath(lock), `${lock}.queue`);
    } finally {
      release();
    }
    // Negative control: a lock at another directory's path does not block this append.
    const other = claimProcessLock(mailboxSequenceLockPath(slow.locksDir, join(mb, "to-owner")));
    try {
      assert.equal((await slow.store.append(mb, "request", request(2))).seq, 1);
    } finally {
      other();
    }
  } finally {
    slow.cleanup();
  }
});

test("remove with stillDead vetoes on a busy sequence lock without waiting, calling stillDead or touching anything (#190)", async (t) => {
  await ws.store.append(box(), "request", request(1));
  // A synchronous wait shows as a blocking Atomics.wait or, since each claim of a sequence lock
  // publishes it by one rename to the lock's path, as a second rename, whatever the machine's speed.
  const blocked = t.mock.method(Atomics, "wait", () => "timed-out" as const);
  const rename = fs.renameSync;
  const claimed: string[] = [];
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    claimed.push(String(to));
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  // The mailbox lock is free and the first one taken; the busy one is a kind directory's, so the
  // veto must also release what was already taken.
  for (const held of [seqLockOf(join(box(), "to-child")), seqLockOf(box())]) {
    const release = claimProcessLock(held);
    try {
      let called = false;
      claimed.length = 0;
      assert.equal(
        ws.store.remove(box(), () => ((called = true), true)),
        false,
      );
      assert.equal(
        claimed.filter((to) => to === held).length,
        1,
        "a busy lock is tried once, not waited for",
      );
      assert.equal(blocked.mock.callCount(), 0, "never blocked");
      assert.equal(called, false, "stillDead is not asked while a writer is active");
      assert.equal(existsSync(box()), true, "nothing was removed");
      assert.equal(ws.store.list(box(), ["request"]).length, 1);
      assert.deepEqual(seqLocksLeft(), [basename(held)], "only the writer's lock is left held");
    } finally {
      release();
    }
  }
  // Negative control: once no writer holds a lock the same call removes the mailbox.
  assert.equal(
    ws.store.remove(box(), () => true),
    true,
  );
  assert.equal(existsSync(box()), false);
});

test("remove with stillDead vetoes while a writer is queued for a sequence lock", async () => {
  await ws.store.append(box(), "request", request(1));
  const queue = `${seqLockOf(join(box(), "to-child"))}.queue`;
  mkdirSync(queue, { recursive: true });
  const ticket = join(
    queue,
    `${String(Date.now()).padStart(15, "0")}-${process.pid}-${randomUUID()}`,
  );
  writeFileSync(ticket, "{}"); // unverifiable owner: counts as live until the wait bound passes
  assert.equal(
    ws.store.remove(box(), () => true),
    false,
  );
  assert.equal(existsSync(box()), true);
  assert.deepEqual(seqLocksLeft(), [], "no lock was left held");
  rmSync(queue, { recursive: true });
  assert.equal(
    ws.store.remove(box(), () => true),
    true,
  );
});

test("collect and remove refuse a mailbox that is a symlink and leave its target alone", () => {
  const outside = mkdtempSync(join(tmpdir(), "pelegate-outside-"));
  try {
    const mb = box();
    ws.store.writeState(mb, agentState({ lifecycle: "settled", updatedAt: 1 }));
    // Replace the mailbox by a link to a directory outside the root that holds a copy of its state.
    writeFileSync(join(outside, "state.json"), readFileSync(join(mb, "state.json")));
    ws.cleanup();
    ws = storeWorkspace();
    mkdirSync(ws.mailboxRoot, { recursive: true });
    symlinkSync(outside, box());
    const report = ws.store.collect(ws.clock.now());
    assert.deepEqual(report.removed, []);
    assert.equal(report.issues.length, 1);
    assert.match(report.issues[0]!.message, /symbolic link.*delete the link by hand/);
    assertMailboxError(() => ws.store.remove(box()), "PATH_UNMANAGED", /symbolic link/);
    assert.equal(existsSync(join(outside, "state.json")), true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a mailbox reached through a symlinked root is the same mailbox as through the real root", async () => {
  const link = join(ws.dir, "link-to-mailboxes");
  mkdirSync(ws.mailboxRoot, { recursive: true });
  symlinkSync(ws.mailboxRoot, link);
  const viaLink = new FileMailboxStore({
    mailboxRoot: link,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => ws.settings,
    clock: ws.clock,
  });
  assert.equal(viaLink.locate("scope-session", "worker"), box());
  assert.equal((await ws.store.append(box(), "request", request(1))).seq, 1);
  // The link spelling of the same directory is accepted and shares the sequence counter.
  assert.equal((await viaLink.append(join(link, basename(box())), "request", request(2))).seq, 2);
});

/** Three mailboxes of one scope, written through `ws.store`. */
function threeMailboxes(): string[] {
  return ["a", "b", "c"].map((label) => {
    const mailbox = ws.store.locate("scope-session", label);
    ws.store.writeState(mailbox, agentState({ scopeId: "scope-session", label }));
    return mailbox;
  });
}

/** A second store on `ws`'s roots: its own caches, so nothing it reports is an earlier store's. */
function storeOnWorkspace(): FileMailboxStore {
  return new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => ws.settings,
    clock: ws.clock,
  });
}

function drain<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

test("a scan resolves the mailbox root's real path once, not once per mailbox (#346)", (t) => {
  threeMailboxes();
  const store = storeOnWorkspace();
  let calls = 0;
  const original = fs.realpathSync;
  t.mock.method(fs, "realpathSync", (...args: Parameters<typeof fs.realpathSync>) => {
    calls += 1;
    return original(...args);
  });
  syncBuiltinESMExports();
  const count = (run: () => { entries: unknown[] }): number => {
    calls = 0;
    assert.equal(run().entries.length, 3);
    return calls;
  };
  try {
    assert.equal(
      count(() => store.scan("scope-session")),
      1,
      "fresh scan",
    );
    assert.equal(
      count(() => store.scan("scope-session", { cached: true })),
      1,
      "cached scan",
    );
    assert.equal(
      count(() => store.scan("scope-session", { cached: true })),
      1,
      "cache hits",
    );
    assert.equal(
      count(() => drain(store.scanBatches(10))),
      1,
      "one batch",
    );
    // A batched scan checks the root again after each yield: the event loop ran in between.
    assert.equal(
      count(() => drain(store.scanBatches(1))),
      3,
      "one per batch",
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("a scan refuses every mailbox once the mailbox root is swapped for a symlink (#346)", () => {
  const mailboxes = threeMailboxes();
  // Built before the swap: a store built after it would take the link's target as its root. One
  // store per kind of scan keeps each report its own.
  const [fresh, cached, batched, reader] = [1, 2, 3, 4].map(storeOnWorkspace);
  const moved = join(ws.dir, "moved-mailboxes");
  renameSync(ws.mailboxRoot, moved);
  symlinkSync(moved, ws.mailboxRoot);
  const refused = (result: {
    entries: unknown[];
    issues: { mailbox: string; message: string }[];
  }) => {
    assert.deepEqual(result.entries, []);
    assert.deepEqual(result.issues.map((issue) => issue.mailbox).sort(), [...mailboxes].sort());
    for (const issue of result.issues)
      assert.match(issue.message, /directly under the mailbox root/);
  };
  refused(fresh!.scan("scope-session"));
  refused(cached!.scan("scope-session", { cached: true }));
  refused(drain(batched!.scanBatches(10)));
  // A caller-supplied id under the swapped root is refused as before.
  assertMailboxError(() => reader!.readState(mailboxes[0]!), "PATH_UNMANAGED");
});

test("a scan whose mailbox root cannot be resolved reports every mailbox with the cause (#346)", (t) => {
  const mailboxes = threeMailboxes();
  const root = dirname(mailboxes[0]!);
  // Built before the mock: a store resolves its roots when it is built.
  const [fresh, cached, batched] = [1, 2, 3].map(storeOnWorkspace);
  const original = fs.realpathSync;
  t.mock.method(fs, "realpathSync", (...args: Parameters<typeof fs.realpathSync>) => {
    if (String(args[0]) === root)
      throw Object.assign(new Error(`EACCES: permission denied, realpath '${root}'`), {
        code: "EACCES",
      });
    return original(...args);
  });
  syncBuiltinESMExports();
  const refused = (result: {
    entries: unknown[];
    issues: { mailbox: string; file?: string; message: string }[];
  }) => {
    assert.deepEqual(result.entries, []);
    assert.deepEqual(result.issues.map((issue) => issue.mailbox).sort(), [...mailboxes].sort());
    for (const issue of result.issues) {
      assert.match(issue.message, /EACCES/);
      // Not a MailboxError, so the issue names the state file it stood in front of.
      assert.equal(issue.file, join(issue.mailbox, "state.json"));
    }
  };
  try {
    refused(fresh!.scan("scope-session"));
    refused(cached!.scan("scope-session", { cached: true }));
    refused(drain(batched!.scanBatches(10)));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  // Once the root resolves again, the same store finds every mailbox: the refusal is not remembered.
  const recovered = fresh!.scan("scope-session");
  assert.deepEqual(recovered.issues, []);
  assert.deepEqual(recovered.entries.map((e) => e.mailbox).sort(), [...mailboxes].sort());
});

test("a batched scan refuses the mailboxes it reads after the root is swapped between batches (#346)", () => {
  threeMailboxes();
  const store = storeOnWorkspace();
  const steps = store.scanBatches(1);
  // The listing pass yields before the second and third name; the first read follows the second
  // yield, and the next yield comes before the second read.
  for (let n = 0; n < 2; n++) assert.equal(steps.next().done, false, "listing");
  assert.equal(steps.next().done, false, "first mailbox read");
  const moved = join(ws.dir, "moved-mailboxes");
  renameSync(ws.mailboxRoot, moved);
  symlinkSync(moved, ws.mailboxRoot);
  const result = drain(steps);
  assert.equal(result.entries.length, 1, "read before the swap");
  assert.equal(result.issues.length, 2, "refused after it");
  for (const issue of result.issues) assert.match(issue.message, /directly under the mailbox root/);
});

/** Swaps the mailbox root for a symlink to the moved directory; the returned function undoes it. */
function swapMailboxRoot(): () => void {
  const moved = join(ws.dir, "moved-mailboxes");
  renameSync(ws.mailboxRoot, moved);
  symlinkSync(moved, ws.mailboxRoot);
  return () => {
    // A rename back, not a copy: each state file keeps its signature, as after a real recovery.
    rmSync(ws.mailboxRoot);
    renameSync(moved, ws.mailboxRoot);
  };
}

test("a store's scans find its mailboxes again once a swapped root is restored (#356)", () => {
  const mailboxes = threeMailboxes();
  // One store for every scan: the refusal must not be remembered per mailbox.
  const store = storeOnWorkspace();
  const scans = {
    fresh: () => store.scan("scope-session"),
    cached: () => store.scan("scope-session", { cached: true }),
  };
  const restore = swapMailboxRoot();
  for (const [kind, scan] of Object.entries(scans)) {
    const refused = scan();
    assert.deepEqual(refused.entries, [], kind);
    assert.equal(refused.issues.length, 3, kind);
    for (const issue of refused.issues) {
      assert.match(issue.message, /directly under the mailbox root/, kind);
      assert.equal(issue.file, undefined, `${kind}: a refusal names no file`);
    }
  }
  restore();
  for (const [kind, scan] of Object.entries(scans)) {
    const found = scan();
    assert.deepEqual(found.issues, [], kind);
    assert.deepEqual(found.entries.map((e) => e.mailbox).sort(), [...mailboxes].sort(), kind);
  }
});

test("an invalid state found before a root outage is still reported unread after it (#356)", (t) => {
  threeMailboxes();
  const store = storeOnWorkspace();
  const broken = ws.store.locate("scope-session", "broken");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "state.json"), "{not json");
  const before = store.scan("scope-session").issues;
  assert.deepEqual(
    before.map((issue) => issue.mailbox),
    [broken],
  );
  const restore = swapMailboxRoot();
  const during = store.scan("scope-session").issues;
  assert.equal(during.length, 4, "every mailbox is refused");
  for (const issue of during) assert.match(issue.message, /directly under the mailbox root/);
  restore();
  const read = recordStateReads(t);
  const after = store.scan("scope-session");
  assert.equal(after.entries.length, 3);
  assert.deepEqual(after.issues, before, "the earlier report stands");
  assert.equal(read.includes(broken), false, "and the unchanged file is not read again");
});

test("sweepTemporaryFiles removes stale temp files but never a fresh one, a link or a real record", async () => {
  const mb = box();
  ws.store.writeState(mb, agentState({ lifecycle: "running", updatedAt: ws.clock.now() }));
  await ws.store.append(mb, "request", request(1));
  const requests = join(mb, KINDS.find((def) => def.name === "request")!.storage.directory);
  const ancient = new Date(1000);
  const stale = [join(mb, ".state.json.aaa.tmp"), join(requests, ".r.bbb.tmp")];
  for (const file of stale) {
    writeFileSync(file, "partial");
    utimesSync(file, ancient, ancient);
  }
  const fresh = join(mb, ".state.json.fresh.tmp");
  writeFileSync(fresh, "being written");
  const link = join(mb, ".state.json.link.tmp");
  symlinkSync(join(ws.dir, "target"), link);
  const record = join(
    requests,
    readdirSync(requests).find((name) => !name.endsWith(".tmp"))!,
  );
  assert.deepEqual(await ws.store.sweepTemporaryFiles(ws.clock.now() - 1), []);
  for (const file of stale) assert.equal(existsSync(file), false, file);
  assert.equal(existsSync(fresh), true, "fresh temp file is kept");
  assert.equal(readdirSync(mb).includes(basename(link)), true, "link is kept");
  assert.equal(existsSync(record), true);
});

test("sweepTemporaryFiles never sweeps a symlinked direction directory into an outside directory", async () => {
  const mb = box();
  ws.store.writeState(mb, agentState({ lifecycle: "running", updatedAt: ws.clock.now() }));
  await ws.store.append(mb, "request", request(1));
  const requests = join(mb, KINDS.find((def) => def.name === "request")!.storage.directory);
  const outside = mkdtempSync(join(tmpdir(), "pelegate-outside-"));
  try {
    const victim = join(outside, ".x.tmp");
    writeFileSync(victim, "outside the data root");
    utimesSync(victim, new Date(1000), new Date(1000));
    rmSync(requests, { recursive: true, force: true });
    symlinkSync(outside, requests);
    await ws.store.sweepTemporaryFiles(ws.clock.now() - 1);
    assert.equal(existsSync(victim), true, "a file outside the data root is never deleted");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("sweepTemporaryFiles also sweeps peer inboxes, and collect leaves temp files alone", async () => {
  const inbox = ws.store.peerInbox("sess-1");
  mkdirSync(inbox, { recursive: true });
  const stale = join(inbox, ".peer.json.aaa.tmp");
  writeFileSync(stale, "partial");
  utimesSync(stale, new Date(1000), new Date(1000));
  ws.store.collect(ws.clock.now() - 1);
  assert.equal(
    existsSync(stale),
    true,
    "collect no longer walks temp files: that is the async sweep's job",
  );
  assert.deepEqual(await ws.store.sweepTemporaryFiles(ws.clock.now() - 1), []);
  assert.equal(existsSync(stale), false);
});

test("sweepTemporaryFiles never follows a symlinked mailbox directory", async () => {
  const outside = mkdtempSync(join(tmpdir(), "pelegate-outside-"));
  try {
    // In a record directory: directly under the link, the per-directory sweep's own link check would
    // save it. Mutation: the `isDirectory` check in `sweepTemporaryFiles` removed.
    mkdirSync(join(outside, "to-child"));
    const victim = join(outside, "to-child", ".x.json.aaa.tmp");
    writeFileSync(victim, "outside the data root");
    utimesSync(victim, new Date(1000), new Date(1000));
    mkdirSync(dirname(box()), { recursive: true });
    symlinkSync(outside, join(dirname(box()), "linked"));
    assert.deepEqual(await ws.store.sweepTemporaryFiles(ws.clock.now() - 1), []);
    assert.equal(existsSync(victim), true, "a file outside the data root is never deleted");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("sweepTemporaryFiles returns to the event loop while it walks, and stops on abort", async () => {
  for (let n = 0; n < 12; n++)
    mkdirSync(ws.store.locate("scope-session", `w${n}`), { recursive: true });
  let turns = 0;
  let running = true;
  const spin = () => {
    if (!running) return;
    turns++;
    setImmediate(spin);
  };
  setImmediate(spin);
  try {
    await ws.store.sweepTemporaryFiles(ws.clock.now());
  } finally {
    running = false;
  }
  // A synchronous walk would finish before the first turn; every awaited call here is one.
  assert.ok(turns >= 12, `the sweep let the event loop run only ${turns} times over 12 mailboxes`);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(ws.store.sweepTemporaryFiles(ws.clock.now(), controller.signal), {
    name: "AbortError",
  });
});

// -- watching -------------------------------------------------------------------------------

test("watch falls back to polling every mailbox.watchFallbackPollMs and reports only changes", async () => {
  mkdirSync(box(), { recursive: true });
  let calls = 0;
  const stop = ws.store.watch(box(), () => calls++);
  ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs);
  assert.equal(calls, 0, "no change, no callback");
  await ws.store.append(box(), "request", request(1));
  ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs);
  assert.ok(calls >= 1, "poll noticed the new record");
  const seen = calls;
  ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs * 3);
  assert.equal(calls, seen, "quiet again");
  stop();
  stop();
  await ws.store.append(box(), "request", request(2));
  ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs);
  assert.equal(calls, seen, "stopped watchers stay quiet");
});

/**
 * Repeats `action` (if any) every few real ms until `done()` holds, with waitFor's hang guard.
 * FSEvents (macOS) starts a watch on a thread of its own, so a change made within a few ms of `fs.watch` returning can go unreported (the store's fallback poll covers that gap, within
 * one poll interval, which backs off to mailbox.watchFallbackPollMaxMs while idle; these tests keep
 * the poll off). Each repeat is a fresh change, so the first one the live watch sees
 * ends the wait. Never use it where a repeat could satisfy `done` without an event.
 */
async function eventually(
  what: string,
  done: () => boolean,
  action?: () => unknown,
): Promise<void> {
  await waitFor(
    async () => {
      if (done()) return true;
      await action?.();
      return false;
    },
    { what: `an fs event to reach the watcher: ${what}`, intervalMs: 10 },
  );
}

test("watch sees a change through fs.watch before any poll (real clock, poll set to its maximum)", async () => {
  const slow = settingsWith({ mailbox: { watchFallbackPollMs: 60000 } });
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => slow,
    clock: createNodeClock(),
  });
  mkdirSync(join(box(), "to-child"), { recursive: true });
  let notify!: () => void;
  const changed = new Promise<void>((resolve) => (notify = resolve));
  const stop = store.watch(box(), notify);
  let fired = false;
  void changed.then(() => (fired = true));
  try {
    // Appends until the watch reports one: on macOS the first can land before the watch is live.
    let n = 0;
    await eventually(
      "append",
      () => fired,
      () => store.append(box(), "request", request(++n)),
    );
  } finally {
    stop();
  }
});

test("watch logs an unreadable directory once, with the directory and the action, then once when it recovers", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores the file mode this relies on");
  const logger = new CapturingLogger();
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => ws.settings,
    clock: ws.clock,
    logger,
  });
  mkdirSync(box(), { recursive: true });
  const stop = store.watch(box(), () => {});
  try {
    chmodSync(box(), 0o000);
    for (let tick = 0; tick < 4; tick++) ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs);
    chmodSync(box(), 0o700);
    const warns = logger.at("warn").filter((l) => /cannot read/.test(l.message));
    assert.equal(warns.length, 1, "one warning, not one per tick");
    assert.ok(warns[0]!.message.includes(box()), "names the directory");
    assert.match(warns[0]!.message, /Fix the directory permissions or remove the mailbox/);
    ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs);
    assert.equal(logger.at("info").filter((l) => /again/.test(l.message)).length, 1);
    ws.clock.advance(ws.settings.mailbox.watchFallbackPollMs);
    assert.equal(logger.at("info").filter((l) => /again/.test(l.message)).length, 1, "once");
  } finally {
    chmodSync(box(), 0o700);
    stop();
  }
});

// -- scoped scanning (#142) ------------------------------------------------------------------

/** A mailbox of `scope` with a state, as a session of that scope would create it. */
function scopedBox(scope: string, label: string, patch = {}) {
  const mailbox = ws.store.locate(scope, label);
  ws.store.writeState(mailbox, agentState({ scopeId: scope, label, ...patch }));
  return mailbox;
}

test("writing a state does not re-mode an existing mailbox: chmod runs when it is created", (t) => {
  const chmodded: string[] = [];
  const original = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (...args: Parameters<typeof fs.chmodSync>) => {
    chmodded.push(String(args[0]));
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    for (let n = 0; n < 3; n++)
      ws.store.writeState(box(), agentState({ updatedAt: 1700000000000 + n }));
    assert.equal(chmodded.filter((path) => path === box()).length, 1, "once, at creation");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(statSync(box()).mode & 0o777, 0o700);
});

test("a mailbox that exists with a wrong mode is corrected once, then left alone", (t) => {
  mkdirSync(box(), { recursive: true, mode: 0o755 });
  chmodSync(box(), 0o755);
  ws.store.writeState(box(), agentState());
  assert.equal(statSync(box()).mode & 0o777, 0o700, "tightened on first use");
  const chmodded: string[] = [];
  const original = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (...args: Parameters<typeof fs.chmodSync>) => {
    chmodded.push(String(args[0]));
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    ws.store.writeState(box(), agentState({ updatedAt: 1700000000001 }));
    assert.equal(chmodded.filter((path) => path === box()).length, 0, "verified once per store");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

/**
 * The mailboxes whose `state.json` was read, in order: a scan reads states internally (#346), so
 * the file read, not a `readState` call, is what shows which mailboxes it opened.
 */
function recordStateReads(t: import("node:test").TestContext): string[] {
  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  const mailboxes: string[] = [];
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (basename(String(args[0])) === "state.json") mailboxes.push(dirname(String(args[0])));
    return read(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return mailboxes;
}

test("a scoped scan does not open a mailbox it already knows belongs to another scope", (t) => {
  const mine = scopedBox("scope-a", "one");
  const theirs = scopedBox("scope-b", "two");
  assert.equal(ws.store.scan().entries.length, 2, "an all-scope scan learns both");
  const read = recordStateReads(t);
  const scoped = ws.store.scan("scope-a");
  assert.deepEqual(
    scoped.entries.map((e) => e.mailbox),
    [mine],
  );
  assert.deepEqual(read, [mine], "only the mailbox in scope was read");
  // Negative control: the other scope's breakage is still found by an all-scope scan.
  writeFileSync(join(theirs, "state.json"), "{not json");
  assert.deepEqual(ws.store.scan("scope-a").issues, [], "its breakage is not this scope's report");
  assert.equal(ws.store.scan().issues.length, 1, "but an all-scope pass still reports it");
});

test("a scoped scan learns an unseen mailbox's scope by reading it once", (t) => {
  scopedBox("scope-a", "one");
  const theirs = scopedBox("scope-b", "two");
  const fresh = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => ws.settings,
    clock: ws.clock,
  });
  const read = recordStateReads(t);
  fresh.scan("scope-a");
  assert.equal(read.length, 2, "both read the first time");
  fresh.scan("scope-a");
  assert.equal(read.length, 3, "then only the one in scope");
  rmSync(theirs, { recursive: true });
  fresh.scan("scope-a");
  assert.equal(read.length, 4, "a removed directory is forgotten, not an error");
});

test("a mailbox whose state is invalid is not read again until its file changes", (t) => {
  const broken = ws.store.locate("scope-a", "broken");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "state.json"), "{not json");
  const read = recordStateReads(t);
  for (let pass = 0; pass < 3; pass++) {
    const { issues } = ws.store.scan("scope-a");
    assert.equal(issues.length, 1, "still reported on every pass");
    assert.equal(issues[0]!.mailbox, broken);
  }
  assert.equal(read.length, 1, "read once");
  // Negative control: a rewrite is read, and a good one clears the issue.
  ws.store.writeState(broken, agentState({ scopeId: "scope-a", label: "broken" }));
  const fixed = ws.store.scan("scope-a");
  assert.deepEqual(fixed.issues, []);
  assert.equal(fixed.entries.length, 1);
});

// Mutation tried: remembering every read error in `#broken` again. Fails: the second scan of each
// store replays the EIO, since the state file's signature did not change.
for (const cached of [false, true]) {
  test(`a transient read error of a state is retried by the next ${cached ? "cached" : "fresh"} scan (#358)`, (t) => {
    const settled = scopedBox("scope-a", "settled", { lifecycle: "settled" });
    const file = join(settled, "state.json");
    // A store that has not read the file, so a cached scan also opens it.
    const store = storeOnWorkspace();
    let failing = true;
    const { thrown } = failReads(t, file, () => failing);
    const failed = store.scan("scope-a", { cached });
    assert.equal(thrown(), 1, "the failing read was attempted");
    assert.equal(failed.entries.length, 0);
    assert.equal(failed.issues.length, 1);
    assert.equal(failed.issues[0]!.mailbox, settled);
    assert.match(failed.issues[0]!.message, /EIO/);
    failing = false;
    const retried = store.scan("scope-a", { cached });
    assert.deepEqual(retried.issues, []);
    assert.deepEqual(
      retried.entries.map((e) => e.mailbox),
      [settled],
      "the same store finds it",
    );
  });
}

// Mutation tried: remembering RECORD_TOO_LARGE in `#broken` with FILE_CORRUPT. Fails: raising the
// limit does not change the file's signature, so the next scan replays the refusal.
test("a state refused for its size is read again once mailbox.stateLimitBytes is raised (#358)", () => {
  let settings = settingsWith({ mailbox: { stateLimitBytes: 4096 } });
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => settings,
    clock: ws.clock,
  });
  const big = ws.store.locate("scope-a", "big");
  mkdirSync(big, { recursive: true });
  // writeState refuses it, so the oversized state is written raw.
  writeFileSync(
    join(big, "state.json"),
    JSON.stringify(agentState({ scopeId: "scope-a", label: "big", cwd: "x".repeat(5000) })),
  );
  const refused = store.scan("scope-a");
  assert.equal(refused.issues.length, 1);
  assert.match(refused.issues[0]!.message, /over its limit/);
  settings = settingsWith({ mailbox: { stateLimitBytes: 65536 } });
  const raised = store.scan("scope-a");
  assert.deepEqual(raised.issues, []);
  assert.deepEqual(
    raised.entries.map((e) => e.mailbox),
    [big],
  );
});

test("the poll backs off while nothing changes and returns to its base on a change", async () => {
  const base = 1000;
  const settings = settingsWith({
    mailbox: { watchFallbackPollMs: base, watchFallbackPollMaxMs: 4000 },
  });
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => settings,
    clock: ws.clock,
  });
  mkdirSync(box(), { recursive: true });
  let calls = 0;
  const stop = store.watch(box(), () => calls++);
  try {
    // Quiet ticks at 1000, 3000 and 7000 double the delay up to the ceiling of 4000.
    ws.clock.advance(7000);
    await store.append(box(), "request", request(1));
    ws.clock.advance(3999);
    assert.equal(calls, 0, "the next tick is a full ceiling away, not one base interval");
    ws.clock.advance(1);
    assert.equal(calls, 1, "found at the backed-off interval");
    await store.append(box(), "request", request(2));
    ws.clock.advance(base);
    assert.equal(calls, 2, "the interval is back at its base after a change");
  } finally {
    stop();
  }
});

/** Replaces fs.watch with one returning fake watchers, which `watchers` collects; `failing` makes it throw. */
function fakeWatch(t: import("node:test").TestContext, failing: (dir: string) => boolean) {
  const watchers: EventEmitter[] = [];
  t.mock.method(fs, "watch", (dir: string) => {
    if (failing(String(dir))) throw new Error("EMFILE: too many open files, watch");
    const watcher = Object.assign(new EventEmitter(), { close: () => {} });
    watchers.push(watcher);
    return watcher;
  });
  syncBuiltinESMExports();
  return watchers;
}

function backoffStore(): FileMailboxStore {
  const settings = settingsWith({
    mailbox: { watchFallbackPollMs: 1000, watchFallbackPollMaxMs: 4000 },
  });
  return new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => settings,
    clock: ws.clock,
  });
}

test("the poll backs off again once a watch that errored is re-established (#183)", (t) => {
  const watchers = fakeWatch(t, () => false);
  const store = backoffStore();
  mkdirSync(box(), { recursive: true });
  let calls = 0;
  const stop = store.watch(box(), () => calls++);
  try {
    const before = watchers.length;
    watchers[0]?.emit("error", new Error("EIO: transient watch error"));
    // The tick at 1000 re-watches the directory and finds it quiet, so the next is 2000 away.
    ws.clock.advance(1000);
    assert.equal(watchers.length, before + 1, "the poll re-established the lost watch");
    store.append(box(), "request", request(1));
    ws.clock.advance(1999);
    assert.equal(calls, 0, "the next tick is two base intervals away, not one");
    ws.clock.advance(1);
    assert.equal(calls, 1, "found at the backed-off interval");
  } finally {
    stop();
    restoreFs(t);
  }
});

test("the poll stays at its base interval while the watch keeps failing (#183 negative control)", (t) => {
  const store = backoffStore();
  mkdirSync(box(), { recursive: true });
  const watchers = fakeWatch(t, () => true);
  let calls = 0;
  const stop = store.watch(box(), () => calls++);
  try {
    assert.equal(watchers.length, 0, "every watch attempt throws");
    for (let tick = 0; tick < 4; tick++) ws.clock.advance(1000);
    store.append(box(), "request", request(1));
    ws.clock.advance(1000);
    assert.equal(calls, 1, "still polling at the base interval after several quiet ticks");
  } finally {
    stop();
    restoreFs(t);
  }
});

// Mutation tried: attach keeping a degraded directory's entry when its watch fails with ENOENT.
// Fails: the removed mailbox pins the poll at its base interval, so the recreation is found one
// base interval later instead of at the backed-off tick.
test("a degraded mailbox that is removed stops pinning the poll at its base interval (#183)", (t) => {
  const store = backoffStore();
  mkdirSync(box(), { recursive: true });
  writeFileSync(join(box(), "state.json"), "{}"); // so its removal changes the signature
  const original = fs.watch;
  t.mock.method(fs, "watch", (dir: string, ...rest: unknown[]) => {
    if (String(dir) === box() && existsSync(box()))
      throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
    return (original as (...a: unknown[]) => unknown)(dir, ...rest);
  });
  syncBuiltinESMExports();
  let calls = 0;
  const stop = store.watch(box(), () => calls++);
  try {
    rmSync(box(), { recursive: true, force: true });
    ws.clock.advance(1000); // the removal is a change; this tick's watch attempt meets ENOENT
    assert.equal(calls, 1);
    ws.clock.advance(1000); // quiet: the interval doubles to 2000 once nothing pins it
    mkdirSync(box(), { recursive: true });
    writeFileSync(join(box(), "state.json"), "{}");
    ws.clock.advance(1000);
    assert.equal(calls, 1, "backed off: the next tick is not one base interval away");
    ws.clock.advance(1000);
    assert.equal(calls, 2, "found at the backed-off tick");
  } finally {
    stop();
    restoreFs(t);
  }
});

test("on the default settings the poll backs off to ten seconds and a change resets it", async () => {
  assert.equal(DEFAULTS.mailbox.watchFallbackPollMs, 1000);
  assert.equal(DEFAULTS.mailbox.watchFallbackPollMaxMs, 10000);
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => DEFAULTS,
    clock: ws.clock,
  });
  mkdirSync(box(), { recursive: true });
  let calls = 0;
  const stop = store.watch(box(), () => calls++);
  try {
    // Quiet ticks at 1, 3, 7 and 15 seconds leave the interval at its ten-second ceiling.
    ws.clock.advance(15000);
    await store.append(box(), "request", request(1));
    ws.clock.advance(9999);
    assert.equal(calls, 0);
    ws.clock.advance(1);
    assert.equal(calls, 1, "found by the poll at the ceiling");
    await store.append(box(), "request", request(2));
    ws.clock.advance(DEFAULTS.mailbox.watchFallbackPollMs);
    assert.equal(calls, 2, "one base interval after a change");
  } finally {
    stop();
  }
});

test("a poll ceiling below the base interval leaves the base interval", async () => {
  const settings = settingsWith({
    mailbox: { watchFallbackPollMs: 1000, watchFallbackPollMaxMs: 50 },
  });
  const store = new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => settings,
    clock: ws.clock,
  });
  mkdirSync(box(), { recursive: true });
  let calls = 0;
  const stop = store.watch(box(), () => calls++);
  try {
    ws.clock.advance(5000);
    await store.append(box(), "request", request(1));
    ws.clock.advance(1000);
    assert.equal(calls, 1);
  } finally {
    stop();
  }
});

test("processedIds is a snapshot of the marked ids and fails like isProcessed on a damaged file", async () => {
  assert.deepEqual([...ws.store.processedIds(box(), "owner")], [], "no file reads as empty");
  await ws.store.markProcessed(box(), "owner", uuid(1));
  await ws.store.markProcessed(box(), "owner", uuid(2));
  await ws.store.markProcessed(box(), "child", uuid(3));
  const owner = ws.store.processedIds(box(), "owner");
  assert.deepEqual([...owner].sort(), [uuid(1), uuid(2)], "one side's ids only");
  assert.equal(owner.has(uuid(3)), false);
  await ws.store.markProcessed(box(), "owner", uuid(4));
  assert.equal(owner.has(uuid(4)), false, "a mark made after the snapshot is not in it");
  assert.equal(
    ws.store.processedIds(box(), "owner").has(uuid(4)),
    true,
    "the next snapshot has it",
  );
  for (const id of [uuid(1), uuid(2), uuid(3), uuid(4)])
    assert.equal(
      ws.store.isProcessed(box(), "owner", id),
      ws.store.processedIds(box(), "owner").has(id),
    );
  writeFileSync(join(box(), "processed-owner.json"), "{not json");
  assertMailboxError(() => ws.store.processedIds(box(), "owner"), "FILE_CORRUPT");
  assertMailboxError(() => ws.store.isProcessed(box(), "owner", uuid(1)), "FILE_CORRUPT");
});

test("files written atomically leave no temp files behind", async () => {
  ws.store.writeState(box(), agentState());
  await ws.store.append(box(), "request", request(1));
  const all = [box(), join(box(), "to-child")].flatMap((d) => readdirSync(d));
  assert.deepEqual(
    all.filter((n) => n.endsWith(".tmp")),
    [],
  );
  assert.match(readFileSync(join(box(), "state.json"), "utf8"), /"lifecycle":"running"/);
});

// -- durability ----------------------------------------------------------------------------

/** Records the path of every fsynced descriptor; `fail` names a path whose fsync throws. */
function recordFsyncs(t: import("node:test").TestContext, fail?: () => string | undefined) {
  const fdPaths = new Map<number, string>();
  const synced: string[] = [];
  const originalOpen = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = originalOpen(...args);
    fdPaths.set(fd, String(args[0]));
    return fd;
  });
  const originalFsync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const target = fdPaths.get(fd) ?? "";
    synced.push(target);
    if (target === fail?.()) throw new Error(`fsync failed for ${target}`);
    originalFsync(fd);
  });
  syncBuiltinESMExports();
  return synced;
}
const restoreFs = (t: import("node:test").TestContext) => {
  t.mock.restoreAll();
  syncBuiltinESMExports();
};
const posix = process.platform !== "win32";

test("state writes sync the mailbox directory after the rename, not only appended records", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  ws.store.claim(box())();
  const synced = recordFsyncs(t);
  try {
    ws.store.writeState(box(), agentState());
  } finally {
    restoreFs(t);
  }
  assert.equal(synced.at(-1), box());
});

test("a first claim persists the whole new mailbox directory chain before any record", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  const synced = recordFsyncs(t);
  try {
    ws.store.claim(box())();
    ws.store.writeState(box(), agentState());
  } finally {
    restoreFs(t);
  }
  // mailboxes/<box> was created under the workspace dir: its entry and the root's entry are synced.
  for (const directory of [ws.mailboxRoot, ws.dir])
    assert.ok(synced.includes(directory), `startup must sync ${directory}: ${synced.join(",")}`);
  assert.ok(synced.indexOf(ws.dir) < synced.findIndex((path) => path.endsWith(".tmp")));
});

test("a failed parent sync is retried although the directories now exist", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  let failing: string | undefined = ws.mailboxRoot;
  const synced = recordFsyncs(t, () => failing);
  try {
    assert.throws(() => ws.store.claim(box()), /fsync failed/);
    failing = undefined;
    synced.length = 0;
    ws.store.claim(box())();
    assert.ok(synced.includes(ws.mailboxRoot), "the parent that failed is synced on retry");
  } finally {
    restoreFs(t);
  }
});

test("peer inbox creation is persisted back to the peers root's parent", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  const synced = recordFsyncs(t);
  try {
    ws.store.claim(ws.store.peerInbox("sess-1"))();
  } finally {
    restoreFs(t);
  }
  for (const directory of [ws.peersRoot, ws.dir]) assert.ok(synced.includes(directory), directory);
});

// -- retention removals: no fsync, bounded batches (#170) ---------------------------------------

/** Counts every fsync made while it is installed; `stop` restores fs and returns the count. */
function countFsyncs(t: import("node:test").TestContext) {
  let count = 0;
  const original = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    count += 1;
    original(fd);
  });
  syncBuiltinESMExports();
  return () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    return count;
  };
}

/** `count` settled mailboxes last updated at 1, far past any retention cutoff. */
function expiredMailboxes(count: number): string[] {
  return Array.from({ length: count }, (_, n) => {
    const mb = ws.store.locate("scope-session", `worker-${n}`);
    ws.store.writeState(mb, agentState({ lifecycle: "settled", updatedAt: 1 }));
    return mb;
  });
}

test("collect (#170): removing expired mailboxes fsyncs only the claim, once each, and the counter can see more", (t) => {
  const stopSetup = countFsyncs(t);
  const boxes = expiredMailboxes(12);
  assert.ok(
    stopSetup() > boxes.length,
    "negative control: writing the mailboxes does fsync, so the counter works",
  );
  const stop = countFsyncs(t);
  const report = ws.store.collect(ws.clock.now());
  // The claim shares its path with a resume's, so it stays durable; its directory chain sync, the
  // locks' neighbours and the deletes are what the sweep no longer pays (3 per mailbox before).
  assert.equal(stop(), boxes.length, "one fsync per removed mailbox: the durable claim");
  assert.deepEqual([...report.removed].sort(), [...boxes].sort());
  for (const mb of boxes) assert.equal(existsSync(mb), false);
});

test("claim (#170 negative control): a startup claim is still durable", (t) => {
  const mb = ws.store.locate("scope-session", "worker");
  const stop = countFsyncs(t);
  ws.store.claim(mb)();
  assert.ok(stop() > 0, "only the retention sweep skips the claim's fsync");
});

test("collectBatches (#220): yields before every removal, holding no claim, then reports like collect", () => {
  const boxes = expiredMailboxes(7);
  const sweep = ws.store.collectBatches(ws.clock.now(), 3);
  let yields = 0;
  for (let step = sweep.next(); ; step = sweep.next()) {
    if (step.done) {
      assert.deepEqual([...step.value.removed].sort(), [...boxes].sort());
      break;
    }
    yields += 1;
    // A yield holds nothing: a resume can claim any mailbox right now.
    for (const mb of boxes) if (existsSync(mb)) ws.store.claim(mb)();
  }
  // The scan yields too (7 mailboxes in batches of 3: twice listing, twice reading).
  assert.equal(yields, 4 + 7, "a turn before each of the 7 removals, whatever the batch size");
});

test("scanBatches (#204): yields every batchSize mailboxes, holds nothing, and returns what scan returns", () => {
  expiredMailboxes(7);
  const expected = ws.store.scan();
  const steps = ws.store.scanBatches(3);
  let yields = 0;
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) {
      assert.deepEqual(step.value, expected);
      break;
    }
    yields += 1;
  }
  assert.equal(expected.entries.length, 7);
  assert.equal(yields, 4, "7 mailboxes listed and read in batches of 3: two turns for each phase");
});

test("scanBatches (#204): one batch is not interrupted, and a scoped scan stays scoped", () => {
  expiredMailboxes(3);
  assert.equal(ws.store.scanBatches(3).next().done, true);
  const scoped = ws.store.scanBatches(Number.POSITIVE_INFINITY, "no-such-scope").next();
  assert.equal(scoped.done, true);
  assert.deepEqual(scoped.done ? scoped.value.entries : undefined, []);
});

test("collectBatches (#220): the scan's last step does not share a turn with a removal", () => {
  const boxes = expiredMailboxes(3);
  const left = () => boxes.filter((mb) => existsSync(mb)).length;
  const sweep = ws.store.collectBatches(ws.clock.now(), 3);
  // Everything fits one scan batch, so the first turn is the one before the first removal.
  assert.equal(sweep.next().done, false);
  assert.equal(left(), 3, "nothing was removed before the first turn");
  assert.equal(sweep.next().done, false);
  assert.equal(left(), 2, "one removal per turn");
});

test("collectBatches (#170): a mailbox resumed during a yield is kept", () => {
  const boxes = expiredMailboxes(2);
  const sweep = ws.store.collectBatches(ws.clock.now(), 1);
  // Past the scan's own turns, to the yield before the second removal.
  while (boxes.every((mb) => existsSync(mb))) assert.equal(sweep.next().done, false);
  // The last of those turns is the one before the second removal.
  // The scan saw both settled and old; one is already gone, the other has not been visited yet.
  const pending = boxes.filter((mb) => existsSync(mb));
  assert.equal(pending.length, 1);
  const [resumed] = pending as [string];
  ws.store.writeState(resumed, agentState({ lifecycle: "running", updatedAt: ws.clock.now() }));
  const step = sweep.next();
  assert.equal(step.done, true);
  assert.equal(existsSync(resumed), true, "the resumed mailbox survives");
  assert.deepEqual(
    step.value!.removed,
    boxes.filter((mb) => mb !== resumed),
  );
});

// Mutation: the `updatedAt` half of the check under the claim removed.
test("collectBatches: a mailbox resumed and settled again during a yield is kept", () => {
  const [mb] = expiredMailboxes(1) as [string];
  const sweep = ws.store.collectBatches(ws.clock.now(), 5);
  assert.equal(sweep.next().done, false, "the turn before the removal");
  ws.store.writeState(mb, agentState({ lifecycle: "settled", updatedAt: ws.clock.now() }));
  const step = sweep.next();
  assert.equal(step.done, true);
  assert.deepEqual(step.value!.removed, []);
  assert.equal(existsSync(mb), true);
});

// Mutation: the `state.json` unlink in `#removeFiles` dropped, or moved after the recursive delete.
test("remove: a crash before the recursive delete leaves no state, so no ghost agent is listed", (t) => {
  const [mb] = expiredMailboxes(1) as [string];
  t.mock.method(fs, "rmSync", () => {
    throw new Error("crash");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => ws.store.remove(mb), /crash/);
  } finally {
    restoreFs(t);
  }
  assert.equal(existsSync(mb), true, "the crash left the directory");
  assert.deepEqual(ws.store.scan().entries, []);
});

function tombstones(): string[] {
  return readdirSync(ws.mailboxRoot).filter((name) => name.startsWith(".removed."));
}

test("collectBatches (#220): a removed mailbox is out of the store at once and its files go with sweepTemporaryFiles", async () => {
  const [mb] = expiredMailboxes(1) as [string];
  const sweep = ws.store.collectBatches(ws.clock.now(), 5);
  let step = sweep.next();
  while (!step.done) step = sweep.next();
  assert.deepEqual(step.value.removed, [mb]);
  assert.equal(existsSync(mb), false);
  assert.equal(tombstones().length, 1, "the files wait under a tombstone name");
  assert.deepEqual(ws.store.scan().entries, [], "no reader lists a tombstone as a mailbox");
  assert.deepEqual(await ws.store.sweepTemporaryFiles(ws.clock.now()), []);
  assert.deepEqual(tombstones(), []);
});

test("sweepTemporaryFiles (#220): a tombstone left by a crashed pass is deleted, and a new mailbox of that name is untouched", async () => {
  const [mb] = expiredMailboxes(1) as [string];
  const left = join(ws.mailboxRoot, `.removed.${basename(mb)}.crashed`);
  mkdirSync(join(left, "requests"), { recursive: true });
  writeFileSync(join(left, "state.json"), "{}");
  assert.equal(ws.store.scan().entries.length, 1, "only the live mailbox is listed");
  assert.deepEqual(ws.store.scan().issues, []);
  assert.deepEqual(await ws.store.sweepTemporaryFiles(ws.clock.now()), []);
  assert.equal(existsSync(left), false);
  assert.equal(existsSync(mb), true, "the live mailbox stays");
});

test("collect (#220): the synchronous sweep leaves no tombstone, including one a crash left", () => {
  const boxes = expiredMailboxes(2);
  mkdirSync(join(ws.mailboxRoot, ".removed.old.crashed"));
  assert.deepEqual([...ws.store.collect(ws.clock.now()).removed].sort(), [...boxes].sort());
  assert.deepEqual(tombstones(), []);
});

test("collectBatches (#220): a mailbox that gets an unprocessed result during a yield is kept, with no tombstone", async () => {
  const [mb] = expiredMailboxes(1) as [string];
  const sweep = ws.store.collectBatches(ws.clock.now(), 5);
  assert.equal(sweep.next().done, false, "the turn before the removal");
  await ws.store.append(mb, "result", result(1, uuid(900)));
  let step = sweep.next();
  while (!step.done) step = sweep.next();
  assert.deepEqual(step.value.removed, []);
  assert.equal(existsSync(mb), true);
  assert.deepEqual(tombstones(), []);
});

test("collectBatches (#220): a mailbox claimed during a yield is kept, with no tombstone", () => {
  const [mb] = expiredMailboxes(1) as [string];
  const sweep = ws.store.collectBatches(ws.clock.now(), 5);
  assert.equal(sweep.next().done, false, "the turn before the removal");
  const release = ws.store.claim(mb);
  try {
    const step = sweep.next();
    assert.equal(step.done, true);
    assert.deepEqual(step.value!.removed, []);
    assert.equal(existsSync(mb), true);
    assert.deepEqual(tombstones(), []);
  } finally {
    release();
  }
});

// Mutation tried: the root listing without its name filter (MAILBOX_DIR_PATTERN). Fails: the scan
// opens the tombstone and reports its broken state.json as an issue.
test("a tombstone is no mailbox to a scan, and a retired mailbox's records are unreachable (pins the name filter)", async () => {
  const live = scopedBox("scope-a", "live");
  const dead = scopedBox("scope-a", "dead");
  await ws.store.append(dead, "request", request(1, uuid(7)));
  ws.store.retire(dead);
  const [tomb] = tombstones() as [string];
  writeFileSync(join(ws.mailboxRoot, tomb, "state.json"), "{ not json");
  mkdirSync(join(ws.mailboxRoot, tomb, "requests"), { recursive: true });
  assert.deepEqual(ws.store.recordNames(dead, ["request"]), [], "the retired id has no records");
  assert.equal(ws.store.readState(dead), undefined);
  for (const scope of [undefined, "scope-a"]) {
    const { entries, issues } = ws.store.scan(scope);
    assert.deepEqual(
      entries.map((e) => e.mailbox),
      [live],
      String(scope),
    );
    assert.deepEqual(issues, [], `the tombstone is not opened (${String(scope)})`);
  }
});

test("a store whose roots sit under a symlinked directory (macOS /tmp) works on its real path end to end", async () => {
  // The test environment resolves TMPDIR to its real path (#239), so this test is the one place a
  // symlinked root is still exercised: the store canonicalizes its roots, so every path it hands out
  // is the real one, and a claim, a state, a record and a scan all round-trip through the link.
  const real = mkdtempSync(join(tmpdir(), "pelegate-link-target-"));
  const holder = mkdtempSync(join(tmpdir(), "pelegate-link-"));
  const link = join(holder, "root");
  symlinkSync(real, link);
  try {
    const store = new FileMailboxStore({
      mailboxRoot: join(link, "mailboxes"),
      peersRoot: join(link, "peers"),
      locksDir: join(link, "locks"),
      kinds: KINDS,
      settings: () => ws.settings,
      clock: ws.clock,
    });
    const mailbox = store.locate("scope-link", "worker");
    assert.equal(dirname(dirname(mailbox)), realpathSync(real), "located under the real path");
    const release = store.claim(mailbox);
    store.writeState(mailbox, agentState({ scopeId: "scope-link", label: "worker" }));
    await store.append(mailbox, "request", request(1));
    release();
    assert.equal(store.readState(mailbox)?.label, "worker");
    assert.equal(store.list(mailbox, ["request"]).length, 1);
    assert.deepEqual(
      store.scan("scope-link").entries.map((e) => e.mailbox),
      [mailbox],
    );
  } finally {
    rmSync(holder, { recursive: true, force: true });
    rmSync(real, { recursive: true, force: true });
  }
});
