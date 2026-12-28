import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { A, B, mode, nameOf, NOW, traceWorld } from "../../test/support/trace-world.ts";
import { exportTrace } from "../core/trace-export.ts";
import { encodeClock } from "../kinds/trace-format.ts";
import { TRACE_MANIFEST_NAME, traceDirectories } from "../store/trace-files.ts";
import { keepTrace } from "../store/trace-keep.ts";
import { clearTrace, listKeptTraces } from "../store/trace-kept.ts";
import { readTraceDirectory } from "../store/trace-read.ts";
import { parseArgs, type OutputMode, type TraceCommand } from "./args.ts";
import {
  runTrace,
  type TraceClearedCounts,
  type TraceExported,
  type TraceExportFs,
  type TraceKept,
  type TraceStatus,
  type TraceTools,
} from "./trace.ts";

const TOOLS: TraceTools = {
  traceDirectories,
  readTraceDirectory,
  listKeptTraces,
  keepTrace: (options) => keepTrace({ ...options, wait: async () => {} }),
  clearTrace,
  exportTrace,
};

/** A data root with the commands over it. `settings` is the user's own trace section. */
function commands(t: TestContext, settings: Record<string, unknown> = { enabled: true }) {
  const w = traceWorld(t);
  const agentDir = join(w.dir, "agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ pelegate: { trace: settings } }));
  const run = async (
    argv: string[],
    o: {
      output?: OutputMode;
      tools?: Partial<TraceTools>;
      signal?: AbortSignal;
      exportFs?: Partial<TraceExportFs>;
    } = {},
  ) => {
    const parsed = parseArgs(["trace", ...argv]);
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
    const out: string[] = [];
    const err: string[] = [];
    const status = await runTrace({
      command: parsed.args.command as TraceCommand,
      output: o.output ?? "text",
      dataRoot: w.dataRoot,
      agentDir,
      cwd: w.dir,
      tools: { ...TOOLS, ...o.tools },
      now: () => NOW,
      ...(o.signal ? { signal: o.signal } : {}),
      exportFs: { write: writeFileSync, link: linkSync, ...o.exportFs },
      out: (text) => out.push(text),
      err: (text) => err.push(text),
    });
    return { status, out: out.join("\n"), err: err.join("\n") };
  };
  /** Runs a command that has to succeed and returns the value of its JSON output. */
  const value = async <V>(argv: string[], tools: Partial<TraceTools> = {}): Promise<V> => {
    const r = await run(argv, { output: "json", tools });
    assert.equal(r.status, 0, r.out);
    const printed = JSON.parse(r.out) as { ok: boolean; value: V };
    assert.equal(printed.ok, true);
    return printed.value;
  };
  /** Runs a command that has to be refused: exit 2, with the cause and an action. */
  const refused = async (
    argv: string[],
    cause: RegExp,
    action: RegExp,
    tools: Partial<TraceTools> = {},
  ) => {
    const text = await run(argv, { tools });
    assert.equal(text.status, 2, text.out);
    assert.equal(text.out, "");
    assert.match(text.err, cause);
    assert.match(text.err.slice(text.err.indexOf("Action:")), action);
    const json = await run(argv, { output: "json", tools });
    assert.equal(json.status, 2);
    return (JSON.parse(json.out) as { error: { code: string; detail?: unknown } }).error;
  };
  /** Two processes that have each written one operation. */
  const record = async () => {
    for (const process of [A, B]) {
      const writer = w.writer(process);
      writer.record();
      await writer.flush();
    }
  };
  return { ...w, agentDir, run, value, refused, record };
}

test("status says off and how to switch it on when nothing was ever recorded", async (t) => {
  const c = commands(t, {});
  rmSync(c.root, { recursive: true });
  const status = await c.value<TraceStatus>(["status"]);
  assert.equal(status.enabled, false);
  assert.deepEqual(status.live, {
    files: 0,
    sizeBytes: 0,
    processes: 0,
    lost: 0,
    unused: {},
  });
  assert.deepEqual(status.kept, []);
  const { out } = await c.run(["status"]);
  assert.match(out, /^Recording: off\. Set trace\.enabled to true .* start a new session/);
  assert.match(out, /Time covered: none/);
  assert.equal(existsSync(c.root), false, "looking creates nothing");
});

test("status shows size, processes, the time covered, losses, unused entries and kept windows", async (t) => {
  const c = commands(t);
  await c.record();
  const head = readFileSync(join(c.live, nameOf(A, 1)), "utf8").split("\n")[0]!;
  writeFileSync(
    join(c.live, nameOf(A, 2)),
    [head, ...[3, 5].map((lost, i) => clockLine(NOW + i * 60_000, lost))].join("\n") + "\n",
  );
  writeFileSync(join(c.live, "notes.txt"), "x");
  const { name } = await c.value<TraceKept>(["keep"]);
  const status = await c.value<TraceStatus>(["status"]);
  assert.equal(status.enabled, true);
  assert.equal(status.live.files, 3);
  assert.equal(status.live.processes, 2);
  assert.equal(status.live.lost, 5, "the last count of a process, not the sum of its lines");
  assert.ok(status.live.sizeBytes > 0);
  assert.equal(status.live.toMs, NOW + 60_000);
  assert.deepEqual(
    status.kept.map((w) => [w.name, w.files, w.processes, w.problem]),
    [[name, 3, 2, undefined]],
  );
  const { out } = await c.run(["status"]);
  assert.match(out, /^Recording: on/);
  assert.match(out, /Live files: 3, \d+ KiB, from 2 process/);
  assert.ok(out.includes(new Date(NOW + 60_000).toISOString()));
  assert.match(out, /Lost operations: 5 /);
  assert.ok(out.includes(name));
});

/** A clock line as the recorder writes it. */
function clockLine(wallMs: number, lost: number): string {
  return encodeClock({ monotonicUs: wallMs * 1000, wallMs, tickLateUs: 0, lost })!.trimEnd();
}

test("keep prints the window's directory and name; without files it refuses", async (t) => {
  const c = commands(t);
  await c.refused(["keep"], /trace/i, /Action: \S/);
  await c.record();
  const kept = await c.value<TraceKept>(["keep"]);
  assert.equal(kept.directory, join(c.kept, kept.name));
  assert.deepEqual([kept.files, kept.processes, kept.vanished], [2, 2, 0]);
  const { out } = await c.run(["keep"]);
  assert.match(out, /Kept 2 file\(s\) of 2 process\(es\) in /);
  assert.match(out, /pelegate trace export <file> --from /);
});

test("keep refuses beyond trace.keptMax, and when it is interrupted", async (t) => {
  const c = commands(t, { enabled: true, keptMax: 1 });
  await c.record();
  await c.value(["keep"]);
  const error = await c.refused(["keep"], /1/, /pelegate trace clear|keptMax/);
  assert.equal(error.code, "capacity");
  const open = commands(t);
  await open.record();
  const r = await open.run(["keep"], { output: "json", signal: AbortSignal.abort() });
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.out).error.code, "aborted");
  assert.deepEqual(open.keptNames(), []);
});

test("export writes a private file for Perfetto and says what it still shows", async (t) => {
  const c = commands(t);
  await c.record();
  const previous = process.umask(0o277); // would take even the owner's write permission away
  let exported: TraceExported;
  try {
    exported = await c.value<TraceExported>(["export", "out.json"]);
  } finally {
    process.umask(previous);
  }
  assert.equal(exported.file, join(c.dir, "out.json"));
  assert.equal(mode(exported.file), 0o600);
  assert.equal(exported.processes, 2);
  assert.match(exported.shows, /still shows how many agents ran and when they worked/);
  const text = readFileSync(exported.file, "utf8");
  assert.equal(Buffer.byteLength(text), exported.sizeBytes);
  const { traceEvents } = JSON.parse(text) as { traceEvents: { name: string }[] };
  assert.equal(traceEvents.filter((e) => e.name === "peers.list").length, 4);
  assert.equal(text.includes(A), false);
  const { out } = await c.run(["export", "second.json"]);
  assert.match(out, /ui\.perfetto\.dev/);
  assert.match(out, /still shows how many agents ran/);
});

test("export refuses a file that exists, a link and a directory that is missing, and changes nothing", async (t) => {
  const c = commands(t);
  await c.record();
  writeFileSync(join(c.dir, "mine.json"), "mine");
  symlinkSync(join(c.dir, "target"), join(c.dir, "link.json"));
  for (const name of ["mine.json", "link.json"]) {
    const error = await c.refused(["export", name], /exists already/, /another name/);
    assert.equal(error.code, "invalid_request");
  }
  assert.equal(readFileSync(join(c.dir, "mine.json"), "utf8"), "mine");
  assert.equal(existsSync(join(c.dir, "target")), false);
  await c.refused(["export", "no/such/out.json"], /ENOENT/, /Create its directory/);
});

const failing = (code: string) => (): never => {
  throw Object.assign(new Error(code), { code });
};

/** What an export left in the directory it was to write to, made before each use. */
function target(c: ReturnType<typeof commands>) {
  const dir = join(c.dir, "exports");
  mkdirSync(dir, { recursive: true });
  return { file: join(dir, "out.json"), left: () => readdirSync(dir) };
}

test("export onto a directory says what is there and asks for another name", async (t) => {
  const c = commands(t);
  await c.record();
  mkdirSync(join(c.dir, "folder"));
  await c.refused(["export", "folder"], /folder is a directory/, /^Action: Choose another name/);
  const { err } = await c.run(["export", "folder"]);
  assert.doesNotMatch(err, /delete/);
});

test("an export that cannot be written whole leaves nothing, with hard links and without", async (t) => {
  const c = commands(t);
  await c.record();
  const { file, left } = target(c);
  const half = (fail: boolean) => (fd: number, text: string) => {
    writeFileSync(fd, text.slice(0, 10));
    if (fail) failing("ENOSPC")();
    writeFileSync(fd, text.slice(10));
  };
  let writes = 0;
  for (const exportFs of [
    { write: half(true) },
    // The temporary file is written, cannot be linked, and then the file itself fails.
    { link: failing("EPERM"), write: (fd: number, text: string) => half(++writes === 2)(fd, text) },
  ]) {
    const r = await c.run(["export", file], { exportFs });
    assert.equal(r.status, 2);
    assert.match(r.err, /could not be written \(ENOSPC\)\.\s+Action: Check the free space/s);
    assert.deepEqual(left(), []);
  }
  assert.equal(writes, 2);
});

test("export works without hard links, and leaves no temporary file either way", async (t) => {
  const c = commands(t);
  await c.record();
  const { file, left } = target(c);
  for (const exportFs of [{}, { link: failing("ENOTSUP") }]) {
    const r = await c.run(["export", file], { exportFs });
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(left(), ["out.json"]);
    assert.equal(mode(file), 0o600);
    JSON.parse(readFileSync(file, "utf8"));
    rmSync(file);
  }
});

test("a file that takes the name while the export is written is kept", async (t) => {
  const c = commands(t);
  await c.record();
  const { file, left } = target(c);
  const write = (fd: number, text: string) => {
    writeFileSync(fd, text);
    writeFileSync(file, "mine");
  };
  const r = await c.run(["export", file], { exportFs: { write } });
  assert.equal(r.status, 2);
  assert.match(r.err, /exists already/);
  assert.equal(readFileSync(file, "utf8"), "mine");
  assert.deepEqual(left(), ["out.json"]);
});

test("export with nothing recorded writes no file and names the setting only when it is off", async (t) => {
  const on = commands(t);
  await on.refused(["export", "out.json"], /nothing was written/, /Start a new session/);
  assert.equal(existsSync(join(on.dir, "out.json")), false);
  await commands(t, {}).refused(
    ["export", "out.json"],
    /no trace file/,
    /Set trace\.enabled to true/,
  );
});

test("export --from takes a kept window by name or directory, and refuses any other", async (t) => {
  const c = commands(t);
  await c.record();
  const { name, directory } = await c.value<TraceKept>(["keep"]);
  for (const file of c.liveNames()) rmSync(join(c.live, file));
  for (const [i, from] of [name, directory].entries()) {
    const exported = await c.value<TraceExported>(["export", `${i}.json`, "--from", from]);
    assert.equal(exported.processes, 2);
    assert.equal(exported.notices.filter((notice) => notice.includes("manifest")).length, 0);
  }
  for (const from of ["nope", "..", c.live]) {
    const error = await c.refused(
      ["export", "x.json", "--from", from],
      /no kept window/,
      /pelegate trace status/,
    );
    assert.equal(error.code, "not_found");
  }
});

test("export passes on what a kept window lacks: files that are gone, and a manifest it cannot use", async (t) => {
  const c = commands(t);
  await c.record();
  const { name, directory } = await c.value<TraceKept>(["keep"]);
  rmSync(join(directory, nameOf(B, 1)));
  const lacking = await c.value<TraceExported>(["export", "1.json", "--from", name]);
  assert.ok(lacking.notices.some((notice) => /1 process\(es\) of the manifest/.test(notice)));
  writeFileSync(join(directory, TRACE_MANIFEST_NAME), "{");
  const damaged = await c.value<TraceExported>(["export", "2.json", "--from", name]);
  assert.ok(damaged.notices.some((notice) => /are not reported/.test(notice)));
  const { out } = await c.run(["export", "3.json", "--from", name]);
  assert.match(out, /^Note: /m);
  const status = await c.value<TraceStatus>(["status"]);
  assert.ok(status.kept[0]!.problem);
});

test("export reports files it could not use and hands trace.bootToleranceMs to the converter", async (t) => {
  const c = commands(t, { enabled: true, bootToleranceMs: 1234 });
  await c.record();
  mkdirSync(join(c.live, nameOf(A, 7)));
  writeFileSync(join(c.live, nameOf(A, 8)), "not a head\n");
  let within: number | undefined;
  const { notices } = await c.value<TraceExported>(["export", "out.json"], {
    exportTrace: (input) => {
      within = input.sameBootWithinMs;
      return exportTrace(input);
    },
  });
  assert.equal(within, 1234);
  assert.ok(notices.some((notice) => /1 trace file\(s\) could not be read/.test(notice)));
  assert.ok(notices.some((notice) => /1 file\(s\) have no usable first line/.test(notice)));
});

test("clear deletes everything and counts it; what is left is named with the action", async (t) => {
  const c = commands(t);
  await c.record();
  await c.value(["keep"]);
  assert.deepEqual(await c.value<TraceClearedCounts>(["clear"]), {
    liveFiles: 2,
    keptWindows: 1,
    temporary: 0,
  });
  assert.deepEqual([...readdirSync(c.live), ...readdirSync(c.kept)], []);
  const error = await c.refused(["clear"], /Not deleted: one \(EACCES\)/, /Check the permissions/, {
    clearTrace: () => ({
      ok: false,
      liveFiles: 1,
      keptWindows: 0,
      temporary: 0,
      left: [{ name: "one", cause: "EACCES" }],
      action: "Check the permissions",
    }),
  });
  assert.deepEqual(error.detail, {
    liveFiles: 1,
    keptWindows: 0,
    temporary: 0,
    left: [{ name: "one", cause: "EACCES" }],
  });
});

test("a live directory that is no directory is refused with the cause", async (t) => {
  const c = commands(t);
  rmSync(c.live, { recursive: true });
  writeFileSync(c.live, "x");
  for (const argv of [["status"], ["export", "out.json"]])
    await c.refused(argv, /cannot be listed/, /Make it a directory/);
});

test("a bad setting is a warning, and a project cannot switch the display to on", async (t) => {
  const c = commands(t, { enabled: "yes" });
  mkdirSync(join(c.dir, ".pi"));
  writeFileSync(
    join(c.dir, ".pi", "settings.json"),
    JSON.stringify({ pelegate: { trace: { enabled: true } } }),
  );
  const r = await c.run(["status"], { output: "json" });
  assert.equal(r.status, 0);
  assert.match(r.err, /^warn: settings trace\.enabled \(global\)/);
  assert.doesNotMatch(r.err, /project/);
  assert.equal(JSON.parse(r.out).value.enabled, false);
});
