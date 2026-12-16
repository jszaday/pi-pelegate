import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { agentState } from "./store-fixtures.ts";
import {
  childIdentity,
  ownerIdentity,
  RecordingNotifier,
  ScriptedChildSession,
  serviceWorld,
} from "./service-harness.ts";

test("world wires the real stores on a temp dir and cleans it up", () => {
  const w = serviceWorld();
  const box = w.store.locate(w.identity.scopeId, "w");
  w.store.claim(box)();
  w.store.writeState(box, agentState({ scopeId: w.identity.scopeId }));
  assert.equal(w.store.scan(w.identity.scopeId).entries.length, 1);
  assert.equal(w.deps.clock, w.clock);
  assert.ok(existsSync(w.dir));
  w.cleanup();
  assert.equal(existsSync(w.dir), false);
});

// #225: a test that forgets `t.after(world.cleanup)` used to leave a pelegate-service-* directory in
// the system temp dir for good, and 100 a day filled a tmpfs. The child process builds worlds the way
// such a test does and exits; the temp dir it was given must then hold none of them.
test("worlds nobody cleaned up are removed when the process exits", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "pelegate-harness-exit-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const harness = pathToFileURL(join(import.meta.dirname, "service-harness.ts")).href;
  const run = (body: string) => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs"; import { serviceWorld } from ${JSON.stringify(harness)}; ${body}`,
      ],
      { encoding: "utf8", env: { ...process.env, TMPDIR: tmp } },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n").filter(Boolean);
  };
  const dirs = run(
    `const a = serviceWorld(); const b = serviceWorld(); a.cleanup(); fs.mkdirSync(a.dir + "/peers", { recursive: true }); console.log(a.dir, b.dir);`,
  )[0]!.split(" ");
  assert.equal(dirs.length, 2);
  assert.ok(
    dirs.every((d) => d.startsWith(tmp)),
    "the child used the temp dir it was given",
  );
  // The first world was cleaned up and then written to again, as a watcher still running when its test
  // ended does; the second was never cleaned up.
  assert.deepEqual(readdirSync(tmp), [], "neither the recreated nor the forgotten world is left");
  // Only the harness's own directories go: an unrelated one in the temp dir is left alone.
  mkdirSync(join(tmp, "keep"));
  run(`serviceWorld().cleanup();`);
  assert.deepEqual(readdirSync(tmp), ["keep"], "only the harness's own directories are removed");
});

test("worlds are isolated from each other", () => {
  const a = serviceWorld();
  const b = serviceWorld();
  try {
    assert.notEqual(a.dir, b.dir);
    a.logger.info("x");
    assert.equal(b.logger.lines.length, 0);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("identity factories: owner has no child contract, child has one", () => {
  assert.equal(ownerIdentity().child, undefined);
  assert.equal(childIdentity({}, { label: "x" }).child?.label, "x");
  assert.equal(childIdentity().role, "child");
});

test("scripted child session records injections, entries and fires settled until unsubscribed", () => {
  const s = new ScriptedChildSession();
  const seen: boolean[] = [];
  const off = s.onSettled((i) => seen.push(i.aborted));
  s.sendUserMessage("a", "steer");
  s.appendEntry("c", { n: 1 });
  s.idle = false;
  s.settle({ aborted: true });
  assert.deepEqual(s.injections, [{ text: "a", mode: "steer" }]);
  assert.deepEqual(s.entries, [{ customType: "c", data: { n: 1 } }]);
  assert.deepEqual(seen, [true]);
  assert.equal(s.isIdle(), true);
  assert.equal(s.model()?.id, "test-model");
  off();
  s.settle();
  assert.deepEqual(seen, [true], "unsubscribed listener is not called");
});

test("recording notifier keeps deliveries and can simulate pi rejecting", () => {
  const n = new RecordingNotifier();
  n.deliver({ kind: "result", content: "c" });
  assert.equal(n.delivered.length, 1);
  n.failDeliveryWith = new Error("pi rejected");
  assert.throws(() => n.deliver({ kind: "result", content: "d" }), /pi rejected/);
  assert.equal(n.delivered.length, 1);
});
