import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

const STDIO = new URL("./stdio.ts", import.meta.url).href;
const BYTES = 3_000_000; // well above a pipe's buffer, so the write cannot complete synchronously

/** Runs a child that writes BYTES to a pipe and exits at once, optionally flushing first. */
function outputLength(flush: boolean): Promise<number> {
  const script = `
    import { flushStreams } from ${JSON.stringify(STDIO)};
    process.stdout.write("x".repeat(${BYTES}));
    ${flush ? "await flushStreams([process.stdout, process.stderr]);" : ""}
    process.exit();`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
    let length = 0;
    child.stdout.on("data", (chunk: Buffer) => (length += chunk.length));
    child.on("error", reject);
    child.on("close", () => resolve(length));
  });
}

test("flushStreams lets a large write to a pipe finish before process.exit", async () => {
  assert.equal(await outputLength(true), BYTES);
});

test("negative control: without the flush the same exit truncates the output", async () => {
  assert.ok((await outputLength(false)) < BYTES, "the harness must be able to see truncation");
});

test("a reader that closes early (EPIPE) ends the flush quietly, with exit code 0 and no stack trace", (t) => {
  const errFile = `${tmpdir()}/pelegate-epipe-${process.pid}.err`;
  t.after(() => rmSync(errFile, { force: true }));
  const script = `
    import { flushStreams } from ${JSON.stringify(STDIO)};
    process.stdout.write("x".repeat(${BYTES}));
    await flushStreams([process.stdout, process.stderr]);
    process.exit();`;
  const r = spawnSync(
    "/bin/bash",
    [
      "-c",
      `"$NODE" --input-type=module -e "$SCRIPT" 2>"$ERR" | head -c10 >/dev/null; echo "rc=\${PIPESTATUS[0]}"; cat "$ERR"`,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        NODE: process.execPath,
        SCRIPT: script,
        ERR: errFile,
      },
    },
  );
  assert.match(r.stdout, /^rc=0\n$/, r.stdout);
});
