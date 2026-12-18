// Crash tests for the journal writer's rotation (design section 8, #254), split from
// journal-writer-crash.test.ts for the per-file time limit: a real child process killed at each step
// of a rotation. After every kill the notices written before it are all readable, and a fresh process
// opens a new series and carries on.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readJournal, readRegistry } from "../support/journal-notices.ts";
import { HOST, appendedOf, dataRoot, killed, recover, run } from "./support/journal-crash.ts";

const STEPS = [
  ["after-temp", [1], true],
  ["after-link", [1, 2], true],
  ["before-adopt", [1, 2], false],
] as const;

for (const [blockAt, segments, tempLeft] of STEPS) {
  test(`rotation crashed at ${blockAt}: no notice is lost and a restart opens a new series`, async () => {
    const root = dataRoot();
    const { child, line } = run({ mode: "rotate", dataRoot: root, blockAt });
    const reached = await line;
    assert.match(reached, new RegExp(`^reached ${blockAt}`));
    const before = appendedOf(reached);
    assert.ok(before > 100, `a rotation after ${before} notices`);
    await killed(child);
    const [crashed] = readJournal(root);
    assert.deepEqual(crashed!.segments, segments);
    assert.equal(crashed!.notices.length, before, "every notice before the rotation is readable");
    assert.deepEqual(
      crashed!.notices.map((n) => (n.kind === "record" ? n.seq : -1)),
      Array.from({ length: before }, (_, i) => i + 1),
    );
    const seriesDir = join(
      root,
      "journal",
      readdirSync(join(root, "journal")).find((n) => /^[0-9a-f]{32}$/.test(n))!,
      HOST,
      crashed!.series,
    );
    assert.equal(
      readdirSync(seriesDir).some((n) => n.endsWith(".tmp")),
      tempLeft,
      "temporary header file",
    );
    assert.equal(
      readRegistry(root).length,
      1,
      "the dead writer's presence record stays for the sweep (#256)",
    );
    await recover(root, 2);
  });
}
