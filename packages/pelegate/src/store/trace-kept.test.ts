import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { A, B, NOW, failing, nameOf, traceWorld } from "../../test/support/trace-world.ts";
import { TRACE_MANIFEST_NAME, traceTemporaryName } from "./trace-files.ts";
import { clearTrace, listKeptTraces, nodeTraceKeptFs, traceKeptName } from "./trace-kept.ts";

const C = "66666666-6666-4666-8666-666666666666";

async function world(t: TestContext) {
  const w = traceWorld(t);
  const writers = [w.writer(A), w.writer(B)];
  for (const writer of writers) {
    writer.record();
    await writer.flush();
  }
  const keep = async (keptMs = NOW) => {
    const result = await w.keep({ now: () => keptMs });
    assert.ok(result.ok);
    return result;
  };
  const list = (readMaxBytes?: number) => {
    const result = listKeptTraces({
      dataRoot: w.dataRoot,
      settings: w.settings(readMaxBytes === undefined ? {} : { readMaxBytes }),
    });
    assert.ok(result.ok);
    return result.windows;
  };
  return { ...w, writers, keep, list };
}

test("kept windows are listed oldest first with time, size, processes and manifest", async (t) => {
  const w = await world(t);
  assert.deepEqual(w.list(), []);
  const late = await w.keep(NOW + 1000);
  const early = await w.keep(NOW);
  const size = [nameOf(A, 1), nameOf(B, 1)].reduce(
    (sum, name) => sum + statSync(join(w.live, name)).size,
    0,
  );
  const windows = w.list();
  assert.deepEqual(
    windows.map((window) => [window.name, window.path, window.keptMs]),
    [
      [early.name, early.path, NOW],
      [late.name, late.path, NOW + 1000],
    ],
  );
  const [first] = windows;
  assert.equal(first!.sizeBytes, size);
  assert.equal(first!.files, 2);
  assert.equal(first!.processes, 2);
  assert.deepEqual(first!.manifest, w.manifest(early.path));
  assert.equal(first!.problem, undefined);
});

test("windows are listed by time and then name, whatever order the directory gives", async (t) => {
  const w = await world(t);
  const kept = [await w.keep(NOW + 1), await w.keep(NOW), await w.keep(NOW)];
  const [late, ...same] = kept.map((window) => window.name);
  for (const order of [1, -1]) {
    const result = listKeptTraces({
      dataRoot: w.dataRoot,
      settings: w.settings(),
      fs: {
        ...nodeTraceKeptFs,
        list: (dir) =>
          nodeTraceKeptFs
            .list(dir)
            .sort((a, b) => order * a.localeCompare(b))
            .reverse(),
      },
    });
    assert.ok(result.ok);
    assert.deepEqual(
      result.windows.map((window) => window.name),
      [...same.sort(), late],
    );
  }
});

test("a manifest that became a link after it was examined is not followed", async (t) => {
  const w = await world(t);
  const window = await w.keep();
  const manifest = join(window.path, TRACE_MANIFEST_NAME);
  const outside = join(w.dir, "manifest");
  nodeTraceKeptFs.rename(manifest, outside);
  symlinkSync(outside, manifest);
  const result = listKeptTraces({
    dataRoot: w.dataRoot,
    settings: w.settings(),
    fs: {
      ...nodeTraceKeptFs,
      // As if the link had taken the file's place between the two calls.
      lstat: (path) => nodeTraceKeptFs.lstat(path === manifest ? outside : path),
    },
  });
  assert.ok(result.ok);
  assert.equal(result.windows[0]!.manifest, undefined);
  assert.equal(result.windows[0]!.problem?.reason, "unreadable");
});

test("clearing leaves what belongs to another user", async (t) => {
  for (const what of ["file", "directory"] as const) {
    const w = await world(t);
    const window = await w.keep();
    const theirs = what === "file" ? join(window.path, nameOf(A, 1)) : window.path;
    const result = clearTrace({
      dataRoot: w.dataRoot,
      fs: {
        ...nodeTraceKeptFs,
        // No second user is needed: the entry only says that it has another one.
        lstat: (path) => {
          const info = nodeTraceKeptFs.lstat(path);
          return path === theirs ? { ...info, uid: info.uid + 1 } : info;
        },
      },
    });
    assert.equal(result.ok, false, what);
    assert.ok(existsSync(theirs), what);
    assert.equal(
      result.left[0]!.name,
      `kept/${window.name}${what === "file" ? `/${nameOf(A, 1)}` : ""}`,
    );
  }
});

test("a link that lands after the listing is removed by listing again, a few times", async (t) => {
  for (const [landings, gone] of [
    [1, true],
    [100, false],
  ] as const) {
    const w = await world(t);
    mkdirSync(join(w.kept, traceTemporaryName(C)));
    let attempts = 0;
    let used = "";
    const result = clearTrace({
      dataRoot: w.dataRoot,
      fs: {
        ...nodeTraceKeptFs,
        rmdir: (path) => {
          used = basename(path);
          if (attempts++ < landings) writeFileSync(join(path, nameOf(A, attempts)), "x");
          nodeTraceKeptFs.rmdir(path);
        },
      },
    });
    assert.equal(result.ok, gone);
    assert.equal(result.temporary, gone ? 1 : 0);
    assert.equal(attempts, gone ? 2 : 5);
    // What stays is named as it is now, not as before the rename.
    assert.deepEqual(w.keptNames(), gone ? [] : [used]);
    assert.deepEqual(
      result.left.map((left) => left.name),
      gone ? [] : [`kept/${used}`],
    );
  }
});

test("a manifest that cannot be read is named with the reason, and no link is followed", async (t) => {
  const w = await world(t);
  const reasons = ["missing", "not-regular", "version", "invalid", "too-large"] as const;
  const kept: Awaited<ReturnType<typeof w.keep>>[] = [];
  for (const [index] of reasons.entries()) kept.push(await w.keep(NOW + index));
  const manifest = (index: number) => join(kept[index]!.path, TRACE_MANIFEST_NAME);
  const outside = join(w.dir, "manifest");
  writeFileSync(outside, readFileSync(manifest(1)));
  for (const index of [0, 1]) unlinkSync(manifest(index));
  symlinkSync(outside, manifest(1));
  writeFileSync(manifest(2), '{"k":"manifest","v":2}\n');
  writeFileSync(manifest(3), "torn");
  writeFileSync(manifest(4), "x".repeat(5000));
  // A link to a window, under the name of one, is not listed; neither is a temporary directory.
  symlinkSync(kept[0]!.path, join(w.kept, traceKeptName(NOW, C)));
  mkdirSync(join(w.kept, traceTemporaryName(C)));
  const windows = w.list(4000);
  assert.deepEqual(
    windows.map((window) => window.problem?.reason),
    reasons,
  );
  for (const { manifest: read, problem, processes } of windows) {
    assert.equal(read, undefined);
    assert.match(problem!.cause, /cannot be described/);
    assert.ok(problem!.action);
    assert.equal(processes, 2);
  }
});

test("a manifest without permission, and a kept directory that is a link, are reported", async (t) => {
  const w = await world(t);
  const window = await w.keep();
  const result = listKeptTraces({
    dataRoot: w.dataRoot,
    settings: w.settings(),
    fs: {
      ...nodeTraceKeptFs,
      read: () => {
        throw failing("EACCES");
      },
    },
  });
  assert.ok(result.ok);
  assert.equal(result.windows[0]!.problem?.reason, "unreadable");
  const outside = join(w.dir, "outside");
  mkdirSync(join(outside, window.name), { recursive: true });
  rmSync(w.kept, { recursive: true });
  symlinkSync(outside, w.kept);
  const linked = listKeptTraces({ dataRoot: w.dataRoot, settings: w.settings() });
  assert.ok(!linked.ok);
  assert.match(linked.cause, /cannot be listed/);
  assert.match(linked.action, /only you can read/);
});

test("clearing removes the windows, leftovers and live files, and keeps the directories", async (t) => {
  const w = await world(t);
  await w.keep();
  await w.keep();
  const temporary = join(w.kept, traceTemporaryName(C));
  mkdirSync(temporary);
  writeFileSync(join(temporary, nameOf(A, 1)), "x");
  mkdirSync(join(w.kept, traceTemporaryName(A)));
  assert.deepEqual(clearTrace({ dataRoot: w.dataRoot }), {
    ok: true,
    liveFiles: 2,
    keptWindows: 2,
    temporary: 2,
    left: [],
  });
  assert.deepEqual(readdirSync(w.root).sort(), ["kept", "live"]);
  assert.deepEqual(w.liveNames(), []);
  assert.deepEqual(w.keptNames(), []);
  // A process that still records gets a file again with its next flush.
  w.writers[0]!.record();
  await w.writers[0]!.flush();
  assert.equal(w.liveNames().length, 1);
});

test("clearing does nothing where nothing was ever recorded", (t) => {
  const w = traceWorld(t);
  rmSync(w.root, { recursive: true });
  const nothing = { ok: true, liveFiles: 0, keptWindows: 0, temporary: 0, left: [] };
  assert.deepEqual(clearTrace({ dataRoot: w.dataRoot }), nothing);
  assert.equal(existsSync(w.root), false);
});

test("clearing touches only the exact names, follows no link, and reports what stays", async (t) => {
  const w = await world(t);
  const window = await w.keep();
  const outside = join(w.dir, "outside");
  mkdirSync(outside);
  const victim = join(outside, nameOf(A, 1));
  writeFileSync(victim, "victim");
  writeFileSync(join(w.live, "notes.txt"), "mine");
  writeFileSync(join(w.kept, "notes.txt"), "mine");
  mkdirSync(join(w.kept, "my-own"));
  symlinkSync(victim, join(w.live, nameOf(C, 1)));
  symlinkSync(victim, join(window.path, nameOf(C, 1)));
  writeFileSync(join(window.path, "notes.txt"), "mine");
  symlinkSync(outside, join(w.kept, traceKeptName(NOW, C)));
  symlinkSync(outside, join(w.kept, traceTemporaryName(C)));
  const result = clearTrace({ dataRoot: w.dataRoot });
  assert.equal(result.ok, false);
  assert.match(result.action!, /remove it/);
  assert.equal(result.keptWindows, 0);
  assert.equal(result.temporary, 0);
  assert.equal(result.liveFiles, 2);
  assert.deepEqual(
    result.left.map((left) => left.name).sort(),
    [
      `kept/${traceTemporaryName(C)}`,
      `kept/${traceKeptName(NOW, C)}`,
      `kept/${window.name}`,
      `kept/${window.name}/${nameOf(C, 1)}`,
      `live/${nameOf(C, 1)}`,
    ].sort(),
  );
  assert.equal(readFileSync(victim, "utf8"), "victim");
  assert.deepEqual(readdirSync(outside), [nameOf(A, 1)]);
  assert.deepEqual(w.liveNames(), [nameOf(C, 1), "notes.txt"].sort());
  assert.deepEqual(readdirSync(window.path).sort(), [nameOf(C, 1), "notes.txt"].sort());
  assert.ok(existsSync(join(w.kept, "my-own")));
  assert.ok(existsSync(join(w.kept, "notes.txt")));
});

test("clearing follows no link to the trace, live or kept directory", async (t) => {
  for (const which of ["root", "live", "kept"] as const) {
    const w = await world(t);
    const outside = join(w.dir, "outside");
    const inside = which === "root" ? join(outside, "live") : outside;
    mkdirSync(inside, { recursive: true });
    const victim = join(inside, which === "kept" ? "notes" : nameOf(C, 1));
    writeFileSync(victim, "victim");
    if (which === "kept") mkdirSync(join(outside, traceKeptName(NOW, C)));
    rmSync(w[which], { recursive: true });
    symlinkSync(outside, w[which]);
    const result = clearTrace({ dataRoot: w.dataRoot });
    assert.equal(result.ok, false, which);
    assert.ok(existsSync(victim), which);
    if (which === "kept") assert.equal(readdirSync(outside).length, 2);
  }
});

test("clearing reports what it cannot remove and goes on", async (t) => {
  const w = await world(t);
  const window = await w.keep();
  const result = clearTrace({
    dataRoot: w.dataRoot,
    fs: {
      ...nodeTraceKeptFs,
      unlink: (path) => {
        if (path.endsWith(nameOf(A, 1))) throw failing("EACCES");
        nodeTraceKeptFs.unlink(path);
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.liveFiles, 1);
  assert.deepEqual(result.left, [
    { name: `live/${nameOf(A, 1)}`, cause: "EACCES" },
    { name: `kept/${window.name}/${nameOf(A, 1)}`, cause: "EACCES" },
    { name: `kept/${window.name}`, cause: "the directory could not be removed (ENOTEMPTY)" },
  ]);
});

test("a window that gets its final name while clearing runs is removed too", async (t) => {
  const w = await world(t);
  const temporary = join(w.kept, traceTemporaryName(C));
  mkdirSync(temporary);
  writeFileSync(join(temporary, nameOf(A, 1)), "x");
  const result = clearTrace({
    dataRoot: w.dataRoot,
    fs: {
      ...nodeTraceKeptFs,
      // The keeper's rename comes first.
      rename: (from, to) => {
        nodeTraceKeptFs.rename(from, join(w.kept, traceKeptName(NOW, C)));
        nodeTraceKeptFs.rename(from, to);
      },
    },
  });
  assert.deepEqual([result.ok, result.temporary, result.keptWindows], [true, 0, 1]);
  assert.deepEqual(w.keptNames(), []);
});
