// Every stored record that has a reader and a writer round-trips (#134). Readers are tolerant (unknown fields are
// ignored, #101) while writers stay strict, so a reader that handed back the raw parsed object would feed an extra
// field into a strict writer, failing inside rollback paths such as resume's. A test of each side alone cannot see that.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  agentState,
  bootstrap,
  startupReady,
  storeWorkspace,
  type StoreWorkspace,
} from "../../test/support/store-fixtures.ts";
import { FileMailboxStore } from "./mailbox.ts";

let ws: StoreWorkspace;
beforeEach(() => {
  ws = storeWorkspace();
});
afterEach(() => ws.cleanup());

const box = () => ws.store.locate("scope-session", "worker");

interface Pair {
  /** The suffix of the readX / writeX methods. */
  name: "State" | "Bootstrap" | "Startup";
  file: string;
  record: () => object;
  /** True when the writer re-attaches unknown fields found on disk (state.json only, #101). */
  carriesUnknown: boolean;
}

// A new reader/writer pair on the store must be added here: the enumeration test below fails until it is.
const PAIRS: readonly Pair[] = [
  { name: "State", file: "state.json", record: agentState, carriesUnknown: true },
  { name: "Bootstrap", file: "bootstrap.json", record: bootstrap, carriesUnknown: false },
  { name: "Startup", file: "startup.json", record: startupReady, carriesUnknown: false },
];

type Store = Record<string, (...args: unknown[]) => unknown>;
const call = (method: string, ...args: unknown[]) =>
  (ws.store as unknown as Store)[method]!(...args);

function injectExtra(file: string, extra: Record<string, unknown>) {
  const path = join(box(), file);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...extra }));
}

test("every store reader with a matching writer is covered by the round-trip table", () => {
  const methods = Object.getOwnPropertyNames(FileMailboxStore.prototype);
  const readers = methods.filter((m) => /^read[A-Z]/.test(m)).map((m) => m.slice("read".length));
  const writers = methods.filter((m) => /^write[A-Z]/.test(m)).map((m) => m.slice("write".length));
  const paired = readers.filter((name) => writers.includes(name)).sort();
  assert.deepEqual(
    paired,
    PAIRS.map((p) => p.name).sort(),
    "a reader/writer pair on FileMailboxStore is missing from (or extra in) PAIRS in roundtrip.test.ts: add it with a sample record",
  );
});

for (const pair of PAIRS) {
  test(`${pair.name}: a record with an unknown field reads, writes back and reads equal`, () => {
    call(`write${pair.name}`, box(), pair.record());
    injectExtra(pair.file, { harness: "freehand", futureNested: { a: 1 } });
    const read = call(`read${pair.name}`, box());
    assert.deepEqual(read, pair.record(), "the reader hands back only the fields this build knows");
    assert.doesNotThrow(
      () => call(`write${pair.name}`, box(), read),
      "strict writer rejected the reader's output",
    );
    assert.deepEqual(call(`read${pair.name}`, box()), pair.record());
    const onDisk = JSON.parse(readFileSync(join(box(), pair.file), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(
      onDisk.harness !== undefined,
      pair.carriesUnknown,
      "unknown fields carried over only where documented",
    );
  });

  test(`${pair.name}: the writer stays strict about an unknown field (negative control)`, () => {
    // Without this, the round-trip above would also pass if the writer had become tolerant.
    assert.throws(() =>
      call(`write${pair.name}`, box(), { ...pair.record(), harness: "freehand" }),
    );
  });
}

test("state.json round-trips each modelSource and the writer rejects an unknown one", () => {
  for (const modelSource of ["override", "owner", "definition", "host default"] as const) {
    ws.store.writeState(box(), { ...agentState(), modelSource });
    assert.equal(ws.store.readState(box())?.modelSource, modelSource);
  }
  assert.throws(() =>
    ws.store.writeState(box(), { ...agentState(), modelSource: "bogus" } as never),
  );
});
