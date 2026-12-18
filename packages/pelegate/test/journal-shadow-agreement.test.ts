// Agreement of the journal shadow's counters with several real writer processes at once (#274,
// design section 13 slice 6): every change the owner's walk finds, one class of change in one
// mailbox (#289), is matched by a notice of a kind that explains it, whichever process and host
// wrote it. #255 switches discovery onto the journal only on this evidence. The
// harness and its determinism argument are in support/journal-agreement.ts.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  append,
  assertAgreement,
  cleanup,
  owner,
  processed,
  state,
  writer,
} from "./support/journal-agreement.ts";
import { readJournal, readRegistry } from "./support/journal-notices.ts";

after(cleanup);

test("several writers at once on overlapping and disjoint mailboxes: every walk change is matched", async () => {
  const o = owner();
  const writers = [0, 1, 2].map(() => writer(o.dataRoot, "host-a"));
  const ROUNDS = 4;
  for (let round = 0; round < ROUNDS; round++) {
    // Each writer has a mailbox of its own and shares two with the others; appends and marks to a
    // shared mailbox contend for its sequence lock across processes.
    const replies = await Promise.all(
      writers.map((w, i) =>
        w.send({
          cmd: "write",
          flush: true,
          ops: [
            state(`own-${i}`, round),
            append(`own-${i}`, round * 10 + i + 1),
            append("shared-1", round * 10 + i + 1),
            processed("shared-1", round * 10 + i + 1),
            state(`shared-${(round + i) % 2}`, round),
          ],
        }),
      ),
    );
    for (const r of replies) assert.equal(r.stats!.dropped, 0, JSON.stringify(r));
    o.compare(round % 2 === 0);
  }
  const stats = o.settle();
  // Round 0 creates five mailboxes (own-0, own-1, own-2, shared-1 and shared-0), each one `other`
  // unit, as a mailbox first seen is. In each later round, each own-i has a state write and a
  // request appended (`state`, `record:to-child`: 2 units, 6 for three writers); shared-1 has three
  // requests appended, three processed marks and, as (round + i) % 2 takes both values over three
  // writers, a state write (`record:to-child`, `processed`, `state`: 3 units); shared-0 has state
  // writes only (1 unit). Several writes of one class in one mailbox are one unit: 5 + 3 * 10.
  assert.equal(o.observed(), 35);
  assertAgreement(stats, o.observed());
  assert.equal(stats.seriesCreated, 3, "one series per writer process");
  for (const w of writers) await w.killed();
});

test("two host identifiers writing into one root: the owner reads both hosts' series and every change is matched", async () => {
  const o = owner();
  const hosts = ["host-a", "host-b"];
  const writers = hosts.map((h) => writer(o.dataRoot, h));
  for (let round = 0; round < 3; round++) {
    const replies = await Promise.all(
      writers.map((w, i) =>
        w.send({
          cmd: "write",
          flush: true,
          ops: [
            state(`${hosts[i]}-${i}`, round),
            append("both-hosts", round * 10 + i + 1),
            state(`both-${round % 2}`, round),
          ],
        }),
      ),
    );
    for (const r of replies) assert.equal(r.stats!.dropped, 0, JSON.stringify(r));
    o.compare(round % 2 === 1);
  }
  const stats = o.settle();
  // Round 0 creates host-a-0, host-b-1, both-hosts and both-0: four `other` units. Round 1 writes
  // the state of host-a-0 and host-b-1 (`state` each), appends two requests to both-hosts (one
  // `record:to-child` unit) and creates both-1 (`other`): four units. Round 2 is round 1 with
  // both-0's state written instead (`state`): four units.
  assert.equal(o.observed(), 12);
  assertAgreement(stats, o.observed());
  const series = readJournal(o.dataRoot);
  assert.deepEqual([...new Set(series.map((s) => s.host))].sort(), ["host-a", "host-b"]);
  assert.equal(stats.seriesCreated, hosts.length);
  assert.deepEqual(
    readRegistry(o.dataRoot)
      .map((r) => r["hostId"])
      .sort(),
    hosts,
    "each writer registered under its own host",
  );
  for (const w of writers) await w.killed();
});
