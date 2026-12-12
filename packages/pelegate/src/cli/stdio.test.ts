import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
