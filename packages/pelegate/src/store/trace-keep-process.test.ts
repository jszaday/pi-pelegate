// The rule of docs/design-trace.md, section 10, with real processes: a span may be missing from a kept
// window only if it was in the oldest files of its writer. Writers and the keeper run at the same
// time; nothing depends on how long anything takes.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { A, B, traceWorld } from "../../test/support/trace-world.ts";
import { nodeTraceKeptFs } from "./trace-kept.ts";
import { readTraceDirectory } from "./trace-read.ts";

const FIXTURE = fileURLToPath(new URL("./trace-keep-child.fixture.ts", import.meta.url));
const C = "66666666-6666-4666-8666-666666666666";
const KEEPINGS = 5;

interface Answer {
  last: number;
  file: number;
}

/** A writer process. Commands are answered in the order in which they are sent. */
function writerProcess(dataRoot: string, uuid: string) {
  const child: ChildProcess = spawn(process.execPath, [FIXTURE, dataRoot, uuid], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const waiting: { resolve: (answer: Answer) => void; reject: (error: Error) => void }[] = [];
  const answer = () =>
    new Promise<Answer>((resolve, reject) => void waiting.push({ resolve, reject }));
  child.on("message", (message) => waiting.shift()!.resolve(message as Answer));
  child.on("exit", () => {
    for (const pending of waiting.splice(0)) pending.reject(new Error("the writer ended early"));
  });
  const ready = answer();
  return {
    uuid,
    child,
    ready,
    send: (command: "round" | "flush") => {
      const reply = answer();
      child.send(command);
      return reply;
    },
  };
}

// Only a guard against a hang: a busy machine has taken most of the default limit.
const HANG_GUARD = { timeout: 120_000 };

test(
  "windows kept while processes record and rotate lose only their oldest files",
  HANG_GUARD,
  async (t) => {
    const w = traceWorld(t);
    const writers = [A, B, C].map((uuid) => writerProcess(w.dataRoot, uuid));
    t.after(() => {
      for (const { child } of writers) child.kill("SIGKILL");
    });
    await Promise.all(writers.map((writer) => writer.ready));
    const roundAll = () => Promise.all(writers.map((writer) => writer.send("round")));

    let complete = 0;
    let rotated = 0;
    // The first keeping is quiet while it links, so what is in memory can only arrive by the flush
    // during the wait; in the others the writers go on beside the keeper.
    for (let keeping = 0; keeping < KEEPINGS; keeping++) {
      // Some rounds first, so that each writer has rotated past its limit.
      for (let i = 0; i < 4; i++) await roundAll();
      const before = await roundAll();
      const during: Promise<unknown>[] = [];
      const result = await w.keep({
        trace: { keptMax: KEEPINGS },
        // Each link sets every writer going again, beside the keeper.
        fs: {
          link: (from, to) => {
            if (keeping > 0) during.push(roundAll());
            nodeTraceKeptFs.link(from, to);
          },
        },
        // Stands for "a little more than one flush interval".
        wait: async () => void (await Promise.all(writers.map((writer) => writer.send("flush")))),
      });
      await Promise.all(during);
      assert.ok(result.ok, JSON.stringify(result));
      await Promise.all(writers.map((writer) => writer.send("flush")));
      if (keeping === 0) assert.equal(result.vanished, 0);

      const { files } = readTraceDirectory({ dir: result.path, settings: w.settings() });
      for (const [index, { uuid }] of writers.entries()) {
        const { last, file } = before[index]!;
        const mine = files
          .filter((f) => f.id.process === uuid)
          .sort((x, y) => x.id.number - y.id.number);
        const entry = w.manifestOf(result.path, uuid);
        assert.deepEqual(
          mine.map((f) => f.id.number),
          entry?.files ?? [],
        );
        const ids = new Set(mine.flatMap((f) => f.file.operations.map((o) => o.id)));
        // Between two files with consecutive numbers nothing is missing.
        let previous: number | undefined;
        let previousNumber = 0;
        for (const { id, file: read } of mine) {
          for (const operation of read.operations) {
            if (previous !== undefined && operation.id > previous + 1)
              assert.ok(id.number > previousNumber + 1, `spans lost inside the window of ${uuid}`);
            previous = Math.max(previous ?? 0, operation.id);
            previousNumber = id.number;
          }
        }
        // With the file that was current when keeping began, every span up to then is there, the written
        // ones and those in memory, from the first file of the unbroken run of numbers that leads to it.
        const numbers = new Set(mine.map((f) => f.id.number));
        if (numbers.has(file)) {
          let start = file;
          while (numbers.has(start - 1)) start -= 1;
          const first = mine.find((f) => f.id.number === start)!.file.operations[0]?.id ?? last + 1;
          for (let id = first; id <= last; id++)
            assert.ok(ids.has(id), `span ${id} of ${uuid} is missing`);
          complete += 1;
        } else if (keeping === 0) {
          assert.fail(`the current file of ${uuid} is not in a window that nothing disturbed`);
        } else if (mine.length > 0) {
          assert.ok(entry!.vanished.includes(file) || mine[0]!.id.number > file, "not reported");
        }
        if (file > 4) rotated += 1;
      }
    }
    // The rule was not met by losing everything, and the writers did rotate.
    assert.ok(complete >= writers.length, "the quiet keeping at least held every current file");
    assert.equal(rotated, KEEPINGS * writers.length);
  },
);
