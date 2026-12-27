import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { shortRoot } from "../../test/support/short-root.ts";
import { openOwnerWakeQueue, OwnerSession } from "../adapters/claude-owner-notifier.ts";
import { ownerTurn } from "./owner-hook.ts";

test("an owner's turn hook that cannot write says so in one line and exits 0", (t) => {
  const dataRoot = join(shortRoot(t), "data");
  const session = new OwnerSession(dataRoot, "s-1");
  session.begin(openOwnerWakeQueue(dataRoot, "terminal:x").directory, undefined, 0);
  const run = (action: "prompt" | "stop") => {
    const lines: string[] = [];
    const code = ownerTurn({
      action,
      dataRoot,
      sessionId: "s-1",
      prompt: "hello",
      now: 1,
      err: (line) => lines.push(line),
    });
    return { code, lines };
  };
  assert.deepEqual(run("stop"), { code: 0, lines: [] });
  // A directory where the mark belongs: the write fails.
  mkdirSync(join(session.directory, "turn-started"));
  const failed = run("prompt");
  assert.equal(failed.code, 0);
  assert.equal(failed.lines.length, 1);
  assert.match(failed.lines[0]!, /^pelegate hook prompt: [^\n]*Action: [^\n]*$/);
});
