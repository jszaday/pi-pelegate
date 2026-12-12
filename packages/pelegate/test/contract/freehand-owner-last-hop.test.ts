// Contract guard for the last hop into a FreeHand owner session (docs/design.md, the mailbox rule):
// the mailbox is the only transport between agents, and the final step into a host session uses that
// host's own input API, never a terminal. The conditions the launcher must keep:
// - it never types into a terminal (no hc send or keys call anywhere in its sources);
// - its only network client is the FreeHand web client, which refuses anything but loopback;
// - a notice is not marked delivered before the session's 2xx answer.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { FakeClock } from "../support/fake-clock.ts";
import { CapturingLogger } from "../support/service-harness.ts";
import { FileQueue } from "../../src/adapters/claude-queue.ts";
import {
  FreehandOwnerNotifier,
  parseOutbox,
  type OutboxRecord,
} from "../../src/adapters/freehand-owner-notifier.ts";
import { FreehandWebError, FreehandWebClient } from "../../src/adapters/freehand-web-client.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const SRC = join(import.meta.dirname, "..", "..", "src");
const FILES = [
  "adapters/freehand-owner-instructions.ts",
  "adapters/freehand-owner-notifier.ts",
  "adapters/freehand-owner-server.ts",
  "adapters/freehand-owner-shim.ts",
  "adapters/freehand-owner-state.ts",
  "adapters/freehand-owner-view.ts",
  "adapters/freehand-web-client.ts",
  "cli/freehand-owner-main.ts",
];

/** Names that type into, or send keys to, a terminal. */
const TERMINAL_INPUT =
  /terminal\.send|terminal\.keys|\bhc\.send\b|\bhc\.keys\b|\.sendKeys\b|["'`]send-keys["'`]|\bhc\s+(send|keys)\b/;

/** Lines of `source` that mention a terminal-input call, ignoring comments that only forbid it. */
export function terminalInputLines(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => TERMINAL_INPUT.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line));
}

test("no source of the FreeHand owner launcher types into a terminal", () => {
  for (const file of FILES)
    assert.deepEqual(terminalInputLines(readFileSync(join(SRC, file), "utf8")), [], file);
});

test("the scan can fail: a call that types into a terminal is found", () => {
  assert.equal(terminalInputLines("await hc.send(terminal, text);").length, 1);
  assert.equal(terminalInputLines("client.call('terminal.keys', {})").length, 1);
  assert.equal(terminalInputLines("// never hc.send here").length, 0);
});

test("the only network call in the launcher's sources is the web client's, which is loopback-only", () => {
  const callers = FILES.filter((file) =>
    /(^|[^.\w#])fetch\(|#fetch\(|\bnew WebSocket\(|node:https?"/.test(
      readFileSync(join(SRC, file), "utf8"),
    ),
  );
  assert.deepEqual(callers, ["adapters/freehand-web-client.ts"]);
  for (const origin of ["http://example.com", "https://127.0.0.1:1", "http://192.168.0.2:8"])
    assert.throws(
      () => new FreehandWebClient({ origin, token: "t", requestTimeoutMs: 1 }),
      /not a loopback address/,
      origin,
    );
});

test("a notice is not marked delivered while the POST is pending or after any failed answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fh-contract-"));
  try {
    const outbox = new FileQueue<OutboxRecord>({
      directory: join(dir, "outbox"),
      parse: parseOutbox,
      anchor: dir,
    });
    for (const outcome of ["pending", "http-500", "http-403", "network"] as const) {
      const delivered: string[] = [];
      const notifier = new FreehandOwnerNotifier({
        post: () =>
          outcome === "pending"
            ? new Promise(() => undefined)
            : Promise.reject(
                new FreehandWebError("scripted. Action: none.", {
                  status: outcome === "http-500" ? 500 : outcome === "http-403" ? 403 : 0,
                  retryable: outcome !== "http-403",
                }),
              ),
        outbox,
        clock: new FakeClock(0),
        logger: new CapturingLogger(),
        alert: () => undefined,
        retryMinMs: 10,
        retryMaxMs: 20,
      });
      notifier.deliver({ kind: "result", content: "x" }, () => delivered.push(outcome));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(delivered, [], outcome);
      notifier.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
