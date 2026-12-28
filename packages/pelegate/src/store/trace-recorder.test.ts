import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { DEFAULTS, type Settings } from "../settings/schema.ts";
import { ensureTraceDirectories, traceDirectories } from "./trace-files.ts";
import { readTraceDirectory } from "./trace-read.ts";
import {
  TraceRecorder,
  nodeTraceRecorderFs,
  type TraceRecorderFs,
  type TraceRecorderOptions,
} from "./trace-recorder.ts";
import { sweepTrace } from "./trace-sweep.ts";

const PROCESS = "22222222-2222-4222-8222-222222222222";
const START_MS = 1_800_000_000_000;

const settingsWith = (trace: Partial<Settings["trace"]>) => () => ({
  ...DEFAULTS,
  trace: { ...DEFAULTS.trace, ...trace },
});

function dataRootOf(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "trace-recorder-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "data");
}

interface Setup {
  trace?: Partial<Settings["trace"]>;
  fs?: Partial<TraceRecorderFs>;
  role?: TraceRecorderOptions["process"]["role"];
  dataRoot?: string;
  silent?: boolean;
}

function setup(t: TestContext, options: Setup = {}) {
  const dataRoot = options.dataRoot ?? dataRootOf(t);
  const clock = new FakeClock(START_MS);
  const warnings: string[] = [];
  let exit: (() => void) | undefined;
  const log = (message: string, fields?: unknown) =>
    void warnings.push(`${message} ${JSON.stringify(fields)}`);
  const settings = settingsWith(options.trace ?? {});
  const recorder = new TraceRecorder({
    dataRoot,
    process: {
      role: options.role ?? "command",
      startMs: START_MS,
      startUs: START_MS * 1000,
      pid: 123,
      process: PROCESS,
    },
    settings,
    clock,
    logger: options.silent ? undefined : { debug: log, info: log, warn: log, error: log },
    fs: { ...nodeTraceRecorderFs, ...options.fs },
    monotonicUs: () => clock.now() * 1000,
    onExit: (close) => {
      exit = close;
      return () => (exit = undefined);
    },
  });
  t.after(() => recorder.close());
  const live = traceDirectories(dataRoot).live;
  const read = () => readTraceDirectory({ dir: live, settings });
  /** The operations of all files, by id; a later file wins. */
  const operations = () =>
    new Map(
      read()
        .files.sort((a, b) => a.id.number - b.id.number)
        .flatMap(({ file }) => file.operations.map((o) => [o.id, o] as const)),
    );
  const text = () =>
    readdirSync(live)
      .map((name) => readFileSync(join(live, name), "utf8"))
      .join("");
  const names = () => readdirSync(live).sort((a, b) => numberOf(a) - numberOf(b));
  const run = (count: number) => {
    for (let i = 0; i < count; i++) recorder.start("peers.list").end("ok");
  };
  return {
    recorder,
    clock,
    warnings,
    dataRoot,
    live,
    read,
    operations,
    text,
    names,
    run,
    exit: () => exit?.(),
    registered: () => exit !== undefined,
  };
}

const numberOf = (name: string) => Number(name.slice(name.lastIndexOf("-") + 1, -".jsonl".length));
const mode = (path: string) => statSync(path).mode & 0o7777;
const fail = (code: string) => Object.assign(new Error(`${code} at /secret/path`), { code });

/** The real write, counted: shows what the timer wrote without asking for a flush. */
function countedWrites() {
  let calls = 0;
  const write: TraceRecorderFs["write"] = (fd, data) => {
    calls += 1;
    return nodeTraceRecorderFs.write(fd, data);
  };
  return { write, calls: () => calls };
}

/** Writes that wait until the test lets each one through. */
function heldWrites() {
  const held: (() => void)[] = [];
  let calls = 0;
  const write: TraceRecorderFs["write"] = (fd, data) => {
    calls += 1;
    return new Promise((resolve) => {
      held.push(() => void nodeTraceRecorderFs.write(fd, data).then(resolve));
    });
  };
  return { write, release: () => held.shift()!(), calls: () => calls };
}

test("the file exists with its head from the start, private under any umask", (t) => {
  for (const umask of [0o000, 0o777]) {
    const before = process.umask();
    const dataRoot = dataRootOf(t);
    mkdirSync(dataRoot, { recursive: true });
    process.umask(umask);
    let w;
    try {
      w = setup(t, { dataRoot });
    } finally {
      process.umask(before);
    }
    const [name] = w.names();
    assert.equal(w.read().files[0]?.file.head.pid, 123);
    const { root, live, kept } = traceDirectories(dataRoot);
    for (const dir of [root, live, kept]) assert.equal(mode(dir), 0o700, `${dir} ${umask}`);
    assert.equal(mode(join(live, name!)), 0o600);
  }
});

test("directories that exist with a looser mode are corrected", (t) => {
  const dataRoot = dataRootOf(t);
  const { root, live, kept } = traceDirectories(dataRoot);
  mkdirSync(live, { recursive: true });
  mkdirSync(kept);
  for (const dir of [root, live, kept]) chmodSync(dir, 0o777);
  ensureTraceDirectories(dataRoot);
  for (const dir of [root, live, kept]) assert.equal(mode(dir), 0o700, dir);
});

test("a symbolic link in place of a trace directory is refused and nothing is written through it", (t) => {
  for (const which of ["root", "live", "kept"] as const) {
    const dataRoot = dataRootOf(t);
    const directories = traceDirectories(dataRoot);
    const target = join(dataRoot, "elsewhere");
    mkdirSync(target, { recursive: true, mode: 0o755 });
    if (which !== "root") mkdirSync(directories.root);
    symlinkSync(target, directories[which]);
    const w = setup(t, { dataRoot });
    w.run(1);
    w.recorder.close();
    assert.deepEqual(readdirSync(target), [], which);
    assert.equal(mode(target), 0o755, which);
    assert.equal(w.warnings.length, 1, which);
    assert.ok(!w.warnings[0]!.includes(dataRoot), w.warnings[0]);
  }
});

test("a call writes nothing; the timer does after trace.flushMs", async (t) => {
  const counted = countedWrites();
  const w = setup(t, { fs: { write: counted.write } });
  const head = w.text();
  const span = w.recorder.start("delegation.delegate", { request: PROCESS });
  span.add({ run: PROCESS });
  w.run(1);
  assert.equal(w.text(), head);
  w.clock.advance(DEFAULTS.trace.flushMs - 1);
  assert.equal(w.text(), head);
  w.clock.advance(1);
  assert.equal(counted.calls(), 1);
  await w.recorder.flush();
  const open = w.operations().get(1)!;
  assert.equal(open.kind, "open");
  assert.equal(open.run, PROCESS);
  assert.equal(w.operations().get(2)?.kind, "span");
  assert.equal(w.read().files[0]!.file.clocks.length, 1);
});

test("an error and a full batch are written on the next turn", async (t) => {
  const counted = countedWrites();
  const w = setup(t, { trace: { batchMax: 16 }, fs: { write: counted.write } });
  w.recorder.start("peers.list").end("error", "ENOENT");
  w.clock.advance(0);
  assert.equal(counted.calls(), 1, "an error");
  await w.recorder.flush();
  assert.equal(w.operations().size, 1);
  w.run(15);
  w.clock.advance(0);
  assert.equal(counted.calls(), 1, "a batch that is not full waits");
  w.run(1);
  w.clock.advance(0);
  assert.equal(counted.calls(), 2, "a full batch");
  await w.recorder.flush();
  assert.equal(w.operations().size, 17);
});

test("an open line is written once for each file, and again when the request has been sent", async (t) => {
  const w = setup(t);
  const span = w.recorder.start("hc.terminal.read");
  const opens = () => w.text().split('"k":"open"').length - 1;
  await w.recorder.flush();
  w.clock.advance(DEFAULTS.trace.flushMs * 3);
  await w.recorder.flush();
  assert.equal(opens(), 1);
  span.sent(4);
  await w.recorder.flush();
  await w.recorder.flush();
  assert.equal(opens(), 2);
  assert.equal(w.operations().get(1)?.connection, 4);
});

test("an answer after the line was written writes the line again with late", async (t) => {
  const w = setup(t);
  const late = w.recorder.start("hc.terminal.read");
  const early = w.recorder.start("hc.terminal.get");
  early.answered();
  early.end("error", "protocol");
  late.end("aborted");
  await w.recorder.flush();
  assert.equal(w.text().split('"k":"span"').length - 1, 2);
  w.clock.advance(5);
  late.answered();
  late.answered();
  await w.recorder.flush();
  assert.equal(w.text().split('"k":"span"').length - 1, 3);
  const line = w.operations().get(1)!;
  assert.ok(line.kind === "span" && line.lateUs === 5000);
});

test("a tick that came late writes a clock line, one on time with nothing to write does not", async (t) => {
  const w = setup(t);
  w.recorder.start("hc.terminal.read");
  w.clock.advance(DEFAULTS.trace.flushMs);
  await w.recorder.flush();
  w.clock.advance(DEFAULTS.trace.flushMs * 3);
  await w.recorder.flush();
  assert.equal(w.read().files[0]!.file.clocks.length, 1);
  let jump = 0;
  const clock = w.clock as unknown as { now: () => number };
  const now = clock.now.bind(clock);
  clock.now = () => now() + jump;
  jump = DEFAULTS.trace.flushMs * 5;
  w.clock.advance(DEFAULTS.trace.flushMs);
  await w.recorder.flush();
  const clocks = w.read().files[0]!.file.clocks;
  assert.equal(clocks.length, 2);
  assert.ok(clocks[1]!.tickLateUs >= DEFAULTS.trace.flushMs * 1000);
});

test("full disk: the batch is dropped and counted, and the next attempt waits for trace.retryMs", async (t) => {
  let full = true;
  let attempts = 0;
  const w = setup(t, {
    trace: { retryMs: 30_000 },
    fs: {
      write: (fd, data) => {
        attempts += 1;
        return full ? Promise.reject(fail("ENOSPC")) : nodeTraceRecorderFs.write(fd, data);
      },
    },
  });
  w.run(3);
  await w.recorder.flush();
  assert.equal(w.recorder.lost, 3);
  full = false;
  w.run(2);
  w.clock.advance(29_999);
  await w.recorder.flush();
  assert.equal(attempts, 1);
  w.clock.advance(1);
  await w.recorder.flush();
  assert.equal(w.operations().size, 2);
  assert.equal(w.read().files[0]!.file.clocks.at(-1)!.lost, 3);
  assert.equal(w.warnings.length, 1);
  assert.match(w.warnings[0]!, /ENOSPC/);
  assert.ok(!w.warnings[0]!.includes("/secret") && !w.warnings[0]!.includes(w.dataRoot));
});

test("a short write loses only what did not arrive, and the next batch starts a new line", async (t) => {
  let short = true;
  const w = setup(t, {
    fs: {
      write: (fd, data) => {
        if (!short) return nodeTraceRecorderFs.write(fd, data);
        short = false;
        // The first line and part of the second.
        return nodeTraceRecorderFs.write(fd, data.subarray(0, data.indexOf(10) + 10));
      },
    },
  });
  w.run(3);
  await w.recorder.flush();
  assert.equal(w.recorder.lost, 2);
  w.run(1);
  w.clock.advance(DEFAULTS.trace.retryMs);
  await w.recorder.flush();
  assert.deepEqual([...w.operations().keys()], [1, 4]);
  assert.equal(w.read().files[0]!.file.skipped, 1);
  assert.match(w.warnings[0]!, /SHORT_WRITE/);
});

test("a head that cannot be written leaves no file, and is tried again", async (t) => {
  let full = true;
  const w = setup(t, {
    fs: {
      writeSync: (fd, data) => {
        if (full) throw fail("ENOSPC");
        return nodeTraceRecorderFs.writeSync(fd, data);
      },
    },
  });
  assert.deepEqual(w.names(), []);
  full = false;
  w.run(1);
  w.clock.advance(DEFAULTS.trace.retryMs);
  await w.recorder.flush();
  assert.equal(w.operations().size, 1);
});

test("a slow write: one flush at a time, and spans beyond trace.bufferMax are dropped and counted", async (t) => {
  const held = heldWrites();
  const w = setup(t, { trace: { bufferMax: 20, batchMax: 16 }, fs: { write: held.write } });
  w.run(1);
  const first = w.recorder.flush();
  w.run(30);
  assert.equal(w.recorder.lost, 11);
  w.clock.advance(DEFAULTS.trace.flushMs * 3);
  void w.recorder.flush();
  assert.equal(held.calls(), 1);
  held.release();
  await first;
  w.clock.advance(0);
  const second = w.recorder.flush();
  held.release();
  await second;
  w.clock.advance(DEFAULTS.trace.flushMs);
  const third = w.recorder.flush();
  held.release();
  await third;
  assert.equal(w.operations().size, 20);
  assert.equal(w.read().files[0]!.file.clocks.at(-1)!.lost, 11);
});

test("a deleted name: the batch goes into a new file as well", async (t) => {
  const w = setup(t);
  const [first] = w.names();
  unlinkSync(join(w.live, first!));
  w.run(2);
  await w.recorder.flush();
  assert.deepEqual(w.names().map(numberOf), [2]);
  assert.equal(w.operations().size, 2);
});

test("a full file is followed by the next one, and the oldest beyond trace.filesPerProcess is deleted", async (t) => {
  const w = setup(t, { trace: { fileMaxBytes: 1000, filesPerProcess: 2 } });
  for (let i = 0; i < 4; i++) {
    w.run(20);
    await w.recorder.flush();
  }
  assert.deepEqual(w.names().map(numberOf), [4, 5]);
});

test("writes that stay short do not grow a file past its size", async (t) => {
  const w = setup(t, {
    trace: { fileMaxBytes: 1000 },
    fs: { write: (fd, data) => nodeTraceRecorderFs.write(fd, data.subarray(0, data.length - 1)) },
  });
  for (let i = 0; i < 4; i++) {
    w.run(20);
    w.clock.advance(DEFAULTS.trace.retryMs);
    await w.recorder.flush();
  }
  assert.ok(w.names().length > 1);
});

test("a sweep that meets a stopped writer spares its file; one that is too old is replaced", async (t) => {
  const w = setup(t);
  const sweep = (now: number) =>
    sweepTrace({
      dataRoot: w.dataRoot,
      settings: settingsWith({ totalMaxBytes: 0 }),
      now: () => now,
    });
  w.run(1);
  assert.equal(sweep(Date.now()).deleted, 0);
  await w.recorder.flush();
  assert.deepEqual(w.names().map(numberOf), [1]);
  w.run(1);
  assert.equal(sweep(Date.now() + 2 * DEFAULTS.trace.maxAgeMs).deleted, 1);
  await w.recorder.flush();
  assert.deepEqual(w.names().map(numberOf), [2]);
  assert.ok(w.operations().has(2));
});

test("while a file cannot be rotated, recording stops at the size limit and tries again", async (t) => {
  let refuse = false;
  const w = setup(t, {
    trace: { fileMaxBytes: 1000 },
    fs: {
      openNew: (path) => {
        if (refuse) throw fail("EMFILE");
        return nodeTraceRecorderFs.openNew(path);
      },
    },
  });
  refuse = true;
  w.run(20);
  await w.recorder.flush();
  const size = w.text().length;
  w.run(5);
  w.clock.advance(DEFAULTS.trace.retryMs);
  await w.recorder.flush();
  assert.equal(w.text().length, size);
  assert.match(w.warnings[0]!, /EMFILE/);
  refuse = false;
  w.clock.advance(DEFAULTS.trace.retryMs);
  await w.recorder.flush();
  assert.equal(w.operations().size, 25);
  assert.ok(w.names().length > 1);
});

test("exit during an unfinished write writes that batch again and the rest, on a new line", async (t) => {
  const held = heldWrites();
  const w = setup(t, { fs: { write: held.write } });
  w.run(2);
  const running = w.recorder.flush();
  w.run(1);
  w.recorder.start("hc.terminal.run");
  w.exit();
  assert.equal(w.operations().size, 4);
  assert.match(w.text(), /\n\n\{"k":"span"/);
  assert.equal(w.registered(), false);
  held.release();
  await running;
  w.run(1);
  w.recorder.close();
  assert.equal(w.operations().size, 4);
});

test("exit writes batch by batch and rotates in between", (t) => {
  const w = setup(t, {
    trace: { batchMax: 16, bufferMax: 200, fileMaxBytes: 1000, filesPerProcess: 64 },
  });
  w.run(100);
  w.exit();
  assert.equal(w.operations().size, 100);
  assert.ok(w.read().files.length > 5);
  for (const { size } of w.read().files) assert.ok(size < 1000 + 16 * 200, String(size));
});

test("nothing is thrown when every call of the file system fails, and no logger means no warning", async (t) => {
  const broken = () => {
    throw fail("EIO");
  };
  const w = setup(t, {
    silent: true,
    fs: { openNew: broken, writeSync: broken, write: broken, close: broken, unlink: broken },
  });
  w.run(3);
  await w.recorder.flush();
  w.clock.advance(DEFAULTS.trace.retryMs);
  await w.recorder.flush();
  w.recorder.close();
  assert.deepEqual(w.warnings, []);
});

test("an owner sweeps when it starts a file and the last sweep is older than trace.sweepMs; a hook never", async (t) => {
  for (const role of ["owner", "hook"] as const) {
    const w = setup(t, { role, trace: { fileMaxBytes: 1000, filesPerProcess: 64 } });
    const temporary = join(traceDirectories(w.dataRoot).kept, `.tmp-${PROCESS}`);
    const sweeps = async () => {
      mkdirSync(temporary, { recursive: true });
      // Old by the recorder's clock, whatever today's date is.
      const old = (START_MS - 2 * DEFAULTS.trace.maxAgeMs) / 1000;
      utimesSync(temporary, old, old);
      w.run(20);
      await w.recorder.flush();
      w.clock.advance(0);
      return !existsSync(temporary);
    };
    w.clock.advance(0);
    assert.equal(await sweeps(), false, "the first file has just swept");
    w.clock.advance(DEFAULTS.trace.sweepMs + 1);
    assert.equal(await sweeps(), role === "owner", role);
  }
});

const ID = "99999999-9999-4999-8999-999999999999";

test("exit writes each open operation once, however many there are", (t) => {
  let opened = 0;
  const w = setup(t, {
    fs: {
      openNew: (path) => {
        // Far more than needed: ends the run if exit would rotate for ever.
        if (++opened > 50) throw fail("EMFILE");
        return nodeTraceRecorderFs.openNew(path);
      },
    },
  });
  const facts = { run: ID, request: ID, record: ID, terminal: "t1234" };
  for (let i = 0; i < 1300; i++) w.recorder.start("hc.terminal.read", facts);
  w.exit();
  assert.ok(opened < 10, String(opened));
  assert.equal(w.operations().size, 1300);
});

test("a write that fails at exit counts all that is left, and the loss is written", (t) => {
  let failing = false;
  const w = setup(t, {
    trace: { batchMax: 16 },
    fs: {
      writeSync: (fd, data) => {
        if (!failing) return nodeTraceRecorderFs.writeSync(fd, data);
        failing = false;
        throw fail("ENOSPC");
      },
    },
  });
  w.run(40);
  failing = true;
  w.exit();
  assert.equal(w.recorder.lost, 40);
  assert.equal(w.read().files[0]!.file.clocks.at(-1)!.lost, 40);
});

test("after a failed write at exit the open operations still get their lines", (t) => {
  let failing = false;
  const w = setup(t, {
    trace: { batchMax: 16 },
    fs: {
      writeSync: (fd, data) => {
        if (!failing) return nodeTraceRecorderFs.writeSync(fd, data);
        failing = false;
        throw fail("ENOSPC");
      },
    },
  });
  // A full batch of ended spans: the failed write has no room for the open ones.
  w.run(16);
  for (let i = 0; i < 5; i++) w.recorder.start("hc.terminal.read");
  failing = true;
  w.exit();
  assert.equal(w.recorder.lost, 16);
  assert.deepEqual(
    [...w.operations().values()].map((o) => o.kind),
    ["open", "open", "open", "open", "open"],
  );
});

test("a short write to a file whose name is gone counts all its spans as lost", async (t) => {
  let short = true;
  const w = setup(t, {
    fs: {
      write: (fd, data) => {
        if (!short) return nodeTraceRecorderFs.write(fd, data);
        short = false;
        return nodeTraceRecorderFs.write(fd, data.subarray(0, data.indexOf(10) + 10));
      },
    },
  });
  unlinkSync(join(w.live, w.names()[0]!));
  w.run(3);
  await w.recorder.flush();
  assert.equal(w.recorder.lost, 3);
});

test("a write that has ended no longer counts towards the size at exit", async (t) => {
  for (const fails of [false, true]) {
    let failing = false;
    const w = setup(t, {
      trace: { fileMaxBytes: 3000 },
      fs: {
        write: (fd, data) =>
          failing ? Promise.reject(fail("EIO")) : nodeTraceRecorderFs.write(fd, data),
      },
    });
    w.run(20);
    await w.recorder.flush();
    if (fails) {
      failing = true;
      w.run(20);
      await w.recorder.flush();
    }
    w.run(1);
    w.exit();
    assert.equal(w.names().length, 1, `fails: ${fails}`);
  }
});

test("exit during a write counts that write's bytes towards the size of the file", async (t) => {
  const held = heldWrites();
  const w = setup(t, { trace: { fileMaxBytes: 1000 }, fs: { write: held.write } });
  w.run(20);
  const running = w.recorder.flush();
  w.exit();
  held.release();
  await running;
  const sizes = w.names().map((name) => statSync(join(w.live, name)).size);
  assert.equal(w.names().length, 3);
  assert.ok(sizes[0]! < 2500, "only the unconfirmed batch is in the first file");
});

test("a batch that waited reaches the hard-linked file whose live name was deleted", async (t) => {
  const w = setup(t);
  const [first] = w.names();
  const kept = join(w.dataRoot, "linked");
  linkSync(join(w.live, first!), kept);
  w.run(1);
  unlinkSync(join(w.live, first!));
  await w.recorder.flush();
  assert.match(readFileSync(kept, "utf8"), /"k":"span"/);
  assert.equal(w.operations().size, 1);
});

test("rotation closes the previous file", async (t) => {
  const open = new Set<number>();
  const w = setup(t, {
    trace: { fileMaxBytes: 1000 },
    fs: {
      openNew: (path) => {
        const fd = nodeTraceRecorderFs.openNew(path);
        open.add(fd);
        return fd;
      },
      close: (fd) => {
        open.delete(fd);
        nodeTraceRecorderFs.close(fd);
      },
    },
  });
  w.run(20);
  await w.recorder.flush();
  assert.equal(w.names().length, 2);
  assert.equal(open.size, 1);
});

test("spans are counted as lost when the name is gone and no new file starts", async (t) => {
  let refuse = false;
  const w = setup(t, {
    fs: {
      openNew: (path) => {
        if (refuse) throw fail("EMFILE");
        return nodeTraceRecorderFs.openNew(path);
      },
    },
  });
  refuse = true;
  unlinkSync(join(w.live, w.names()[0]!));
  w.run(2);
  await w.recorder.flush();
  assert.equal(w.recorder.lost, 2);
});

test("a failed rotation is tried again only after trace.retryMs", async (t) => {
  let refuse = false;
  let attempts = 0;
  const w = setup(t, {
    trace: { fileMaxBytes: 1000 },
    fs: {
      openNew: (path) => {
        attempts += 1;
        if (refuse) throw fail("EMFILE");
        return nodeTraceRecorderFs.openNew(path);
      },
    },
  });
  refuse = true;
  w.run(20);
  await w.recorder.flush();
  assert.equal(attempts, 2);
  for (const expected of [3, 4]) {
    w.run(1);
    w.clock.advance(DEFAULTS.trace.retryMs - 1);
    await w.recorder.flush();
    assert.equal(attempts, expected - 1);
    w.clock.advance(1);
    await w.recorder.flush();
    assert.equal(attempts, expected);
  }
});

test("the timer is armed again after a write, for what came in meanwhile", async (t) => {
  const held = heldWrites();
  const w = setup(t, { fs: { write: held.write } });
  w.run(1);
  const first = w.recorder.flush();
  w.run(1);
  w.clock.advance(DEFAULTS.trace.flushMs);
  held.release();
  await first;
  w.clock.advance(DEFAULTS.trace.flushMs);
  assert.equal(held.calls(), 2);
  held.release();
  await w.recorder.flush();
});

test("each flush writes a clock line while a request to hc has no answer, and only then", async (t) => {
  const counted = countedWrites();
  const w = setup(t, { fs: { write: counted.write } });
  const tick = async () => {
    const before = counted.calls();
    w.clock.advance(DEFAULTS.trace.flushMs);
    const wrote = counted.calls() - before;
    await w.recorder.flush();
    return wrote;
  };
  w.recorder.start("delegation.delegate");
  const answeredLater = w.recorder.start("hc.terminal.get");
  const ended = w.recorder.start("hc.terminal.read");
  await tick();
  assert.equal(await tick(), 0, "open, but no request sent");
  answeredLater.sent(1);
  await tick();
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 1);
  answeredLater.answered();
  assert.equal(await tick(), 0, "answered");
  ended.sent(1);
  await tick();
  assert.equal(await tick(), 1);
  ended.end("aborted");
  await tick();
  assert.equal(await tick(), 0, "given up");
});

test("exit writes a clock line while a request to hc has no answer", async (t) => {
  const w = setup(t);
  w.recorder.start("hc.terminal.read").sent(1);
  await w.recorder.flush();
  w.clock.advance(25);
  w.exit();
  const clocks = w.read().files[0]!.file.clocks;
  assert.equal(clocks.length, 2);
  assert.equal(clocks[1]!.monotonicUs, (START_MS + 25) * 1000);
});

const FIXTURE = fileURLToPath(new URL("./trace-recorder-child.fixture.ts", import.meta.url));

test("a process killed with SIGKILL leaves the operation it was in", async (t) => {
  const dataRoot = dataRootOf(t);
  const child = spawn(process.execPath, [FIXTURE, dataRoot, "killed"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => void child.kill("SIGKILL"));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    void exited.then(() => reject(new Error("the fixture ended early")));
  });
  child.kill("SIGKILL");
  await exited;
  const [file] = readTraceDirectory({
    dir: traceDirectories(dataRoot).live,
    settings: () => DEFAULTS,
  }).files;
  assert.deepEqual(
    file!.file.operations.map((o) => [o.kind, o.op, o.terminal, o.connection]),
    [["open", "hc.terminal.read", "t7", 1]],
  );
});

test("a process that ends with its timer pending writes what waits at exit", (t) => {
  const dataRoot = dataRootOf(t);
  execFileSync(process.execPath, [FIXTURE, dataRoot, "ends"]);
  const { files } = readTraceDirectory({
    dir: traceDirectories(dataRoot).live,
    settings: () => DEFAULTS,
  });
  assert.equal(files[0]?.file.operations[0]?.kind, "span");
});
