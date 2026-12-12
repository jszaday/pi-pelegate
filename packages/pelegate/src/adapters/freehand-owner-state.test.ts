import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openOwnerState, ownerStateDir } from "./freehand-owner-state.ts";

function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-fh-state-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataRoot = join(root, "data");
  const home = join(root, "fhhome");
  const cwd = join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  let n = 0;
  const open = (over: { cwd?: string; home?: string } = {}) =>
    openOwnerState({
      dataRoot,
      freehandHome: over.home ?? home,
      cwd: over.cwd ?? cwd,
      newOwnerId: () => `fho-test-${++n}`,
    });
  return { root, dataRoot, home, cwd, open };
}

test("a restart in the same FreeHand home and folder is the same owner, with its session", (t) => {
  const w = world(t);
  const first = w.open();
  assert.equal(first.state.ownerId, "fho-test-1");
  first.saveSession("sess-9");
  first.release();
  const second = w.open();
  assert.equal(
    second.state.ownerId,
    "fho-test-1",
    "a random id per start would strand the children",
  );
  assert.equal(second.state.freehandSession, "sess-9");
  second.release();
});

test("another folder or another FreeHand home is another owner", (t) => {
  const w = world(t);
  const other = join(w.root, "other");
  mkdirSync(other);
  const a = w.open();
  const b = w.open({ cwd: other });
  const c = w.open({ home: other });
  assert.equal(new Set([a.state.ownerId, b.state.ownerId, c.state.ownerId]).size, 3);
  for (const h of [a, b, c]) h.release();
});

test("two spellings of one folder share a state (real paths)", (t) => {
  const w = world(t);
  const link = join(w.root, "link");
  symlinkSync(w.cwd, link);
  assert.equal(ownerStateDir(w.dataRoot, w.home, link), ownerStateDir(w.dataRoot, w.home, w.cwd));
});

test("state is private: directory 0700, file 0600", (t) => {
  const w = world(t);
  const h = w.open();
  assert.equal(statSync(h.dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(h.dir, "state.json")).mode & 0o777, 0o600);
  h.release();
});

test("a second launcher for the same owner is refused with the cause and the action", (t) => {
  const w = world(t);
  const first = w.open();
  assert.throws(() => w.open(), /already runs for this FreeHand home and folder.*Action:/s);
  first.release();
  w.open().release();
});

test("a corrupt state file is refused, not replaced by a new identity", (t) => {
  const w = world(t);
  const h = w.open();
  h.release();
  writeFileSync(join(h.dir, "state.json"), "{not json");
  assert.throws(() => w.open(), /not a valid FreeHand owner state.*Action:/s);
  writeFileSync(join(h.dir, "state.json"), '{"ownerId":"../../etc"}');
  assert.throws(() => w.open(), /not a valid FreeHand owner state/);
});

test("a symlinked state root is refused", (t) => {
  const w = world(t);
  mkdirSync(w.dataRoot, { recursive: true });
  const elsewhere = join(w.root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(w.dataRoot, "freehand-owner"));
  assert.throws(() => w.open(), /cannot use its FreeHand owner state.*Action:/s);
});

test("an unwritable data root names the cause and the action", (t) => {
  const w = world(t);
  mkdirSync(w.dataRoot, { recursive: true });
  if (process.getuid?.() === 0) return t.skip("root can write anywhere");
  chmodSync(w.dataRoot, 0o500);
  try {
    assert.throws(() => w.open(), /cannot use its FreeHand owner state.*Action:/s);
  } finally {
    chmodSync(w.dataRoot, 0o700);
  }
});
