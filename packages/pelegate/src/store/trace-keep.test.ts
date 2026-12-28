import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { DEFAULTS } from "../settings/schema.ts";
import {
  A,
  B,
  NOW,
  beforeFirstLink,
  failing,
  mode,
  nameOf,
  traceWorld,
} from "../../test/support/trace-world.ts";
import { TRACE_MANIFEST_NAME, isTraceTemporaryName } from "./trace-files.ts";
import type { TraceKeepResult } from "./trace-keep.ts";
import { clearTrace, nodeTraceKeptFs } from "./trace-kept.ts";

const C = "66666666-6666-4666-8666-666666666666";

function kept(result: TraceKeepResult) {
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}

function refused(result: TraceKeepResult, reason: string, cause: RegExp, action: RegExp) {
  assert.ok(!result.ok, "expected a refusal");
  assert.equal(result.reason, reason, result.cause);
  assert.match(result.cause, cause);
  assert.match(result.action, action);
  assert.doesNotMatch(result.cause + result.action, /secret|trace-keep-/);
}

test("a window holds hard links to the live files and a manifest, private to the user", async (t) => {
  const w = traceWorld(t);
  const umask = process.umask(0o277);
  t.after(() => void process.umask(umask));
  const writer = w.writer(A);
  writer.record(3);
  await writer.flush();
  let temporaryMode = 0;
  let waited = 0;
  const result = kept(
    await w.keep({
      wait: async (ms) => {
        waited = ms;
        const [temporary] = w.keptNames();
        assert.ok(isTraceTemporaryName(temporary!));
        temporaryMode = mode(join(w.kept, temporary!));
      },
    }),
  );
  assert.equal(waited, DEFAULTS.trace.flushMs + DEFAULTS.trace.keepMarginMs);
  assert.match(result.name, new RegExp(`^${NOW}-[0-9a-f-]{36}$`));
  assert.deepEqual(w.keptNames(), [result.name]);
  assert.equal(temporaryMode, 0o700);
  assert.equal(mode(result.path), 0o700);
  assert.equal(mode(join(result.path, TRACE_MANIFEST_NAME)), 0o600);
  assert.equal(mode(join(result.path, nameOf(A, 1))), 0o600);
  assert.deepEqual(w.ids(result.path, A), [1, 2, 3]);
  assert.deepEqual(w.manifest(result.path), {
    version: 1,
    keptMs: NOW,
    processes: [{ startMs: 5, pid: 6, process: A, files: [1], vanished: [], gaps: [] }],
  });
});

test("files are linked oldest first", async (t) => {
  const w = traceWorld(t);
  const writers = [w.handWriter(A), w.handWriter(B), w.handWriter(C)];
  for (const writer of writers) writer.create();
  for (const [index, age] of [2, 3, 1].entries()) {
    const seconds = NOW / 1000 - age;
    utimesSync(writers[index]!.path(), seconds, seconds);
  }
  const linked: string[] = [];
  kept(
    await w.keep({
      fs: {
        link: (from, to) => {
          linked.push(from);
          nodeTraceKeptFs.link(from, to);
        },
      },
    }),
  );
  assert.deepEqual(linked, [writers[1]!.path(), writers[0]!.path(), writers[2]!.path()]);
});

test("listing goes on while it brings new files, at most trace.keepPasses times before the wait", async (t) => {
  const run = async (newFiles: number) => {
    const w = traceWorld(t);
    const writer = w.handWriter(A);
    writer.create();
    let listings = 0;
    let beforeWait = 0;
    const result = kept(
      await w.keep({
        trace: { keepPasses: 4 },
        wait: async () => void (beforeWait = listings),
        fs: {
          list: (dir) => {
            if (dir === w.live) {
              listings += 1;
              if (listings > 1 && listings <= newFiles + 1) writer.create();
            }
            return nodeTraceKeptFs.list(dir);
          },
        },
      }),
    );
    return { beforeWait, listings, files: result.files };
  };
  // Nothing new in the second listing ends it; a writer that never stops is given up on.
  assert.deepEqual(await run(0), { beforeWait: 2, listings: 3, files: 1 });
  assert.deepEqual(await run(100), { beforeWait: 4, listings: 5, files: 5 });
});

test("a rotation between listing and link loses only the oldest file, and the manifest says so", async (t) => {
  const w = traceWorld(t);
  const writer = w.writer(A, { fileMaxBytes: 1, filesPerProcess: 3 });
  writer.record();
  await writer.flush();
  assert.deepEqual(w.liveNames(), [nameOf(A, 1), nameOf(A, 2)]);
  const result = kept(
    await w.keep({
      fs: {
        // Writes synchronously and rotates twice: file 1 is deleted.
        link: beforeFirstLink(() => {
          writer.record();
          writer.recorder.close();
        }),
      },
    }),
  );
  assert.equal(result.vanished, 1);
  assert.deepEqual(w.manifestOf(result.path, A), {
    startMs: 5,
    pid: 6,
    process: A,
    files: [2, 3, 4],
    vanished: [1],
    gaps: [],
  });
  assert.deepEqual(w.ids(result.path, A), [2]);
});

test("every listed file that is lost is in the manifest, at whichever moment it went", async (t) => {
  const w = traceWorld(t);
  const [a, b, c] = [w.handWriter(A), w.handWriter(B), w.handWriter(C)];
  for (const writer of [a, b, c]) writer.create();
  let listings = 0;
  const result = kept(
    await w.keep({
      fs: {
        list: (dir) => {
          const names = nodeTraceKeptFs.list(dir);
          if (dir !== w.live) return names;
          listings += 1;
          // Listed and gone before its lstat, in the first listing and in the one after the wait.
          if (listings === 1) return [...names, nameOf(A, 2)];
          return listings === 3 ? [...names, nameOf(A, 4)] : names;
        },
        // Listed, examined and gone before its link.
        link: (from, to) => {
          if (from === b.path()) unlinkSync(from);
          nodeTraceKeptFs.link(from, to);
        },
      },
    }),
  );
  assert.equal(result.vanished, 3);
  assert.equal(result.files, 2);
  const pick = (process: string) => {
    const { files, vanished, gaps } = w.manifestOf(result.path, process)!;
    return { files, vanished, gaps };
  };
  assert.deepEqual(pick(A), { files: [1], vanished: [2, 4], gaps: [{ from: 3, to: 3 }] });
  assert.deepEqual(pick(B), { files: [], vanished: [1], gaps: [] });
  assert.deepEqual(pick(C), { files: [1], vanished: [], gaps: [] });
});

test("numbers missing between the files of a process are gaps", async (t) => {
  const w = traceWorld(t);
  const writer = w.handWriter(A);
  for (let i = 0; i < 6; i++) {
    writer.create();
    if (i === 1 || i === 2 || i === 4) unlinkSync(writer.path());
  }
  const result = kept(await w.keep());
  assert.deepEqual(w.manifestOf(result.path, A)!.gaps, [
    { from: 2, to: 3 },
    { from: 5, to: 5 },
  ]);
});

test("a writer that starts during the wait is in the window", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const result = kept(
    await w.keep({
      wait: async () => {
        const late = w.writer(B);
        late.record(2);
        await late.flush();
      },
    }),
  );
  assert.equal(result.processes, 2);
  assert.deepEqual(w.ids(result.path, B), [1, 2]);
});

test("the batch of a stopped writer reaches the linked file, also when it then rotates", async (t) => {
  const w = traceWorld(t);
  const writer = w.writer(A, { fileMaxBytes: 1, filesPerProcess: 1 });
  writer.record(3); // in memory while the window is kept
  const result = kept(await w.keep());
  await writer.flush();
  assert.deepEqual(w.liveNames(), [nameOf(A, 2)]);
  assert.deepEqual(w.ids(result.path, A), [1, 2, 3]);

  // Control: rotating first puts the batch where the window has no link.
  const wrong = w.handWriter(B);
  wrong.create();
  const control = kept(await w.keep());
  wrong.rotateThenAppend(1);
  assert.deepEqual(w.ids(control.path, B), []);
});

test("a writer stopped before its first flush is found by the file it has from the start", async (t) => {
  const w = traceWorld(t);
  w.writer(C);
  const writer = w.writer(A);
  writer.record(2);
  const result = kept(await w.keep());
  await writer.flush();
  assert.deepEqual(w.ids(result.path, A), [1, 2]);

  // Control: a file that is created at the first flush is not in the window.
  const wrong = w.handWriter(B);
  const control = kept(await w.keep());
  wrong.create();
  wrong.append(1);
  assert.deepEqual(w.ids(control.path, B), []);
});

test("a sweep that deletes the linked files does not take the next batch from the window", async (t) => {
  const w = traceWorld(t);
  const writer = w.writer(A);
  const wrong = w.handWriter(B);
  wrong.create();
  writer.record(2);
  const result = kept(await w.keep());
  w.sweep({ laterMs: 2 * DEFAULTS.trace.maxAgeMs });
  assert.deepEqual(w.liveNames(), []);
  await writer.flush();
  assert.deepEqual(w.ids(result.path, A), [1, 2]);
  // Control: a writer that checks for its name first writes into a new file only.
  wrong.checkThenAppend(1);
  assert.deepEqual(w.ids(result.path, B), []);
  assert.deepEqual(w.ids(w.live, B), [1]);
});

for (const when of ["before the first listing", "between listing and links"] as const)
  test(`a sweep ${when} spares the file that a stopped writer still writes to`, async (t) => {
    const run = async (sparing: boolean) => {
      const w = traceWorld(t);
      const writer = w.writer(A);
      writer.record(2);
      const other = w.writer(C);
      other.record();
      await other.flush();
      const sweep = () => {
        if (sparing) w.sweep({ totalMaxBytes: 0 });
        else unlinkSync(join(w.live, nameOf(A, 1)));
      };
      if (when === "before the first listing") sweep();
      const result = kept(
        await w.keep({
          fs: when === "between listing and links" ? { link: beforeFirstLink(sweep) } : {},
        }),
      );
      await writer.flush();
      return { ids: w.ids(result.path, A), vanished: w.manifestOf(result.path, A)?.vanished };
    };
    assert.deepEqual(await run(true), { ids: [1, 2], vanished: [] });
    // Control: a sweep that spares nothing. After the listing the manifest still reports the file.
    assert.deepEqual(await run(false), {
      ids: [],
      vanished: when === "between listing and links" ? [1] : undefined,
    });
  });

test("without hard links keeping is refused with the cause, and nothing is left", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const attempt = (code: string) =>
    w.keep({
      fs: {
        link: () => {
          throw failing(code);
        },
      },
    });
  for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EMLINK"]) {
    refused(
      await attempt(code),
      "no-hard-links",
      new RegExp(`hard links \\(${code}\\)`),
      /trace export.*still works/,
    );
    assert.deepEqual(w.keptNames(), [], code);
  }
  refused(await attempt("EIO"), "failed", /EIO/, /free space and permissions/);
  assert.deepEqual(w.keptNames(), []);
});

test("an empty live directory is refused, also when its only file vanished", async (t) => {
  const w = traceWorld(t);
  refused(await w.keep(), "empty", /no trace file/, /trace\.enabled/);
  w.handWriter(A).create();
  const gone = await w.keep({
    fs: { link: beforeFirstLink(() => rmSync(w.live, { recursive: true })) },
  });
  refused(gone, "empty", /vanished/, /trace keep/);
  assert.deepEqual(w.keptNames(), []);
});

test("where nothing was ever recorded keeping is refused and makes no directory", async (t) => {
  const w = traceWorld(t);
  rmSync(w.dataRoot, { recursive: true });
  refused(await w.keep(), "empty", /no trace file/, /trace\.enabled/);
  assert.equal(existsSync(w.dataRoot), false);
});

test("at trace.keptMax windows keeping is refused, and no window is deleted", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const trace = { keptMax: 2 };
  const first = kept(await w.keep({ trace }));
  const second = kept(await w.keep({ trace }));
  // Refused before anything is made or waited for.
  const early = await w.keep({
    trace,
    wait: () => assert.fail("no wait at the limit"),
    fs: { mkdir: () => assert.fail("no directory at the limit") },
  });
  refused(early, "limit", /there already.*keptMax = 2/, /trace clear/);
  assert.deepEqual(w.keptNames(), [first.name, second.name].sort());
  // A link under the name of a window is not a window.
  rmSync(second.path, { recursive: true });
  symlinkSync(first.path, second.path);
  kept(await w.keep({ trace }));
});

test("two keepers at once never leave more windows than trace.keptMax", async (t) => {
  const run = async (keptMax: number) => {
    const w = traceWorld(t);
    w.writer(A);
    let other: TraceKeepResult | undefined;
    const first = await w.keep({
      trace: { keptMax },
      // The other keeper passes the same count and finishes while this one waits.
      wait: async () => void (other = await w.keep({ trace: { keptMax } })),
    });
    return { w, first, other: kept(other!) };
  };
  const tight = await run(1);
  refused(
    tight.first,
    "limit",
    /Another keeping.*no room for both/,
    /^Run .pelegate trace keep. again/,
  );
  assert.deepEqual(tight.w.keptNames(), [tight.other.name]);
  assert.deepEqual(tight.w.manifestOf(tight.other.path, A)!.files, [1]);
  const roomy = await run(2);
  assert.deepEqual(roomy.w.keptNames(), [kept(roomy.first).name, roomy.other.name].sort());
});

test("a keeper over the limit takes its window back to a temporary name before removing it", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const removed: string[] = [];
  const result = await w.keep({
    trace: { keptMax: 1 },
    wait: async () => void kept(await w.keep({ trace: { keptMax: 1 } })),
    fs: {
      unlink: (path) => {
        removed.push(basename(dirname(path)));
        nodeTraceKeptFs.unlink(path);
      },
    },
  });
  refused(result, "limit", /no room/, /trace keep/);
  assert.equal(removed.length, 2);
  for (const directory of removed) assert.ok(isTraceTemporaryName(directory), directory);
});

test("a window that has its final name is removed when the count after it fails", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  let renamed = false;
  const result = await w.keep({
    fs: {
      rename: (from, to) => {
        nodeTraceKeptFs.rename(from, to);
        renamed = true;
      },
      list: (dir) => {
        if (renamed && dir === w.kept) throw failing("EIO");
        return nodeTraceKeptFs.list(dir);
      },
    },
  });
  refused(result, "failed", /EIO/, /keep again/);
  assert.deepEqual(w.keptNames(), []);
});

test("an aborted keeping makes no directory, and lists no more once it is aborted", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const early = await w.keep({
    signal: AbortSignal.abort(),
    fs: { mkdir: () => assert.fail("no directory after an abort") },
  });
  refused(early, "aborted", /aborted/, /trace keep/);
  const controller = new AbortController();
  let listings = 0;
  const listing = await w.keep({
    signal: controller.signal,
    fs: {
      link: beforeFirstLink(() => controller.abort()),
      list: (dir) => {
        if (dir === w.live) listings += 1;
        return nodeTraceKeptFs.list(dir);
      },
    },
  });
  refused(listing, "aborted", /aborted/, /trace keep/);
  assert.equal(listings, 1);
});

test("an aborted keeping removes its temporary directory", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const check = (result: TraceKeepResult) => {
    refused(result, "aborted", /aborted/, /trace keep/);
    assert.deepEqual(w.keptNames(), []);
  };
  check(await w.keep({ signal: AbortSignal.abort() }));
  const listing = new AbortController();
  check(
    await w.keep({
      signal: listing.signal,
      fs: { link: beforeFirstLink(() => listing.abort()) },
      wait: () => assert.fail("no wait after an abort"),
    }),
  );
  // An injected wait that does not look at the signal.
  const waiting = new AbortController();
  check(await w.keep({ signal: waiting.signal, wait: async () => waiting.abort() }));
  // The default wait ends at once; it would otherwise outlast the test's timeout. A keeper that does
  // not pass the signal on still ends after twice that timeout, so that the run does not hang.
  const timer = new AbortController();
  const pending = w.keep({
    signal: timer.signal,
    wait: undefined,
    trace: { flushMs: 20_000 },
  });
  timer.abort();
  check(await pending);
});

test("a failed step is refused with its code and leaves no temporary directory", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const thrower = (code: string) => () => {
    throw failing(code);
  };
  const cases = [
    [{ writeNew: thrower("ENOSPC") }, /ENOSPC/],
    [{ rename: thrower("EACCES") }, /EACCES/],
    [{ mkdir: thrower("EROFS") }, /EROFS/],
    [
      {
        lstat: (path: string) => {
          if (path.endsWith(".jsonl")) throw failing("EIO");
          return nodeTraceKeptFs.lstat(path);
        },
      },
      /cannot be examined/,
    ],
  ] as const;
  for (const [fs, cause] of cases) {
    refused(await w.keep({ fs }), "failed", cause, /keep again/);
    assert.deepEqual(w.keptNames(), [], String(cause));
  }
  refused(await w.keep({ now: () => -1 }), "failed", /manifest/, /keep again/);
  assert.deepEqual(w.keptNames(), []);
  refused(
    await w.keep({ fs: { writeNew: thrower("ENOSPC"), rmdir: thrower("EBUSY") } }),
    "failed",
    /a directory remains.*sweep removes/,
    /keep again/,
  );
  assert.equal(w.keptNames().length, 1);
});

test("trace directories that are not private directories are refused", async (t) => {
  const w = traceWorld(t);
  const outside = join(w.dir, "outside");
  mkdirSync(outside);
  rmSync(w.kept, { recursive: true });
  symlinkSync(outside, w.kept);
  refused(await w.keep(), "directory", /cannot be used/, /only you can read/);
});

test("a symbolic link among the live files is neither linked nor listed in the manifest", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const victim = w.handWriter(B);
  victim.create();
  const outside = join(w.dir, nameOf(C, 1));
  nodeTraceKeptFs.rename(victim.path(), outside);
  symlinkSync(outside, join(w.live, nameOf(C, 1)));
  const result = kept(await w.keep());
  assert.deepEqual(
    w.manifest(result.path).processes.map((p) => p.process),
    [A],
  );
  assert.equal(existsSync(join(result.path, nameOf(C, 1))), false);
});

test("clearing during a keeping makes it fail and leaves no directory", async (t) => {
  const moments = ["while linking", "during the wait", "before the manifest"] as const;
  for (const moment of moments) {
    const w = traceWorld(t);
    w.writer(A);
    w.writer(B);
    const clear = () => assert.ok(clearTrace({ dataRoot: w.dataRoot }).ok);
    const result = await w.keep({
      ...(moment === "during the wait" ? { wait: async () => clear() } : {}),
      ...(moment === "while linking" ? { fs: { link: beforeFirstLink(clear) } } : {}),
      ...(moment === "before the manifest"
        ? {
            fs: {
              writeNew: (path: string, text: string) => {
                clear();
                nodeTraceKeptFs.writeNew(path, text);
              },
            },
          }
        : {}),
    });
    assert.ok(!result.ok, moment);
    assert.equal(result.reason, "cleared", moment);
    assert.deepEqual(w.keptNames(), [], moment);
  }
});

test("a keeping that meets a clearing says so, whatever code the step failed with", async (t) => {
  for (const step of ["private", "link"] as const) {
    const w = traceWorld(t);
    w.writer(A);
    const meet = (code: string) => () => {
      assert.ok(clearTrace({ dataRoot: w.dataRoot }).ok);
      throw failing(code);
    };
    const result = await w.keep({
      fs: step === "private" ? { private: meet("ENOENT") } : { link: meet("EINVAL") },
    });
    refused(result, "cleared", /removed while/, /trace keep/);
    assert.deepEqual(w.keptNames(), [], step);
  }
});

test("a directory that cannot be made private is removed again", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const result = await w.keep({
    fs: {
      private: () => {
        throw failing("EPERM");
      },
    },
  });
  refused(result, "failed", /EPERM/, /keep again/);
  assert.deepEqual(w.keptNames(), []);
});

test("a keeper killed halfway leaves a temporary directory that the sweep removes later", async (t) => {
  const w = traceWorld(t);
  w.writer(A);
  const reached = new Promise<void>((resolve) => {
    // Never settles: the keeper gets no further, as if it had been killed.
    void w.keep({
      wait: () => {
        resolve();
        return new Promise(() => {});
      },
    });
  });
  await reached;
  const [temporary] = w.keptNames();
  assert.ok(isTraceTemporaryName(temporary!));
  assert.equal(w.sweep().temporary, 0);
  assert.deepEqual(w.keptNames(), [temporary]);
  assert.equal(w.sweep({ laterMs: 2 * DEFAULTS.trace.maxAgeMs }).temporary, 1);
  assert.deepEqual(w.keptNames(), []);
});
