// The batched content signature of finished agents' mailboxes (#355): the status tracker checks all
// the finished agents it reads again with one `contentSignatures` call, which makes the managed-path
// check of `#assertManaged` but resolves each distinct parent once per call. It never throws: an id
// it refuses or cannot sign is absent, and the tracker reads that mailbox in full.

import assert from "node:assert/strict";
import fs, { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, type TestContext, test } from "node:test";
import { KINDS } from "../kinds/registry.ts";
import {
  agentState,
  request,
  storeWorkspace,
  type StoreWorkspace,
} from "../../test/support/store-fixtures.ts";
import { FileMailboxStore } from "./mailbox.ts";

let ws: StoreWorkspace;
beforeEach(() => {
  ws = storeWorkspace();
});
afterEach(() => ws.cleanup());

function threeMailboxes(): string[] {
  return ["a", "b", "c"].map((label) => {
    const mailbox = ws.store.locate("scope-session", label);
    ws.store.writeState(mailbox, agentState({ scopeId: "scope-session", label }));
    return mailbox;
  });
}

/** A second store on `ws`'s roots, built before a swap or a mock changes how the roots resolve. */
function storeOnWorkspace(): FileMailboxStore {
  return new FileMailboxStore({
    mailboxRoot: ws.mailboxRoot,
    peersRoot: ws.peersRoot,
    locksDir: ws.locksDir,
    kinds: KINDS,
    settings: () => ws.settings,
    clock: ws.clock,
  });
}

/** Routes `fs.realpathSync` through `impl` for the code under test; the test restores it. */
function mockRealpath(
  t: TestContext,
  impl: (original: typeof fs.realpathSync, path: string) => string,
): void {
  const original = fs.realpathSync;
  t.mock.method(fs, "realpathSync", (...args: Parameters<typeof fs.realpathSync>) =>
    impl(original, String(args[0])),
  );
  syncBuiltinESMExports();
}

function restore(t: TestContext): void {
  t.mock.restoreAll();
  syncBuiltinESMExports();
}

// Mutation tried: resolving the parent for each id (no per-call memo). Fails: 3 calls, not 1.
test("contentSignatures resolves each distinct parent once per call, not once per mailbox (#355)", (t) => {
  const mailboxes = threeMailboxes();
  const peer = ws.store.peerInbox("peer-session");
  // Present, so its realpath is one call (a missing one walks up to its nearest present ancestor).
  mkdirSync(ws.peersRoot, { recursive: true });
  const resolved: string[] = [];
  mockRealpath(t, (original, path) => {
    resolved.push(path);
    return original(path);
  });
  try {
    assert.equal(ws.store.contentSignatures(mailboxes).size, 3);
    assert.deepEqual(resolved, [ws.mailboxRoot], "one realpath of the root for three mailboxes");
    resolved.length = 0;
    assert.equal(ws.store.contentSignatures([...mailboxes, peer]).size, 4);
    assert.deepEqual(resolved, [ws.mailboxRoot, ws.peersRoot], "each root once");
    resolved.length = 0;
    // No cache across calls: the next call resolves the root again.
    ws.store.contentSignatures(mailboxes);
    assert.deepEqual(resolved, [ws.mailboxRoot]);
    resolved.length = 0;
    assert.equal(ws.store.contentSignatures([]).size, 0);
    assert.deepEqual(resolved, [], "an empty call resolves nothing");
  } finally {
    restore(t);
  }
});

// Mutation tried: skipping the managed check (sign any path). Fails: the foreign id is present.
test("contentSignatures leaves out an id not directly under a root, and keeps the others (#355)", () => {
  const mailboxes = threeMailboxes();
  const foreign = join(ws.dir, "elsewhere", "box");
  const nested = join(mailboxes[0]!, "inbox");
  const signatures = ws.store.contentSignatures([foreign, ...mailboxes, nested]);
  assert.deepEqual([...signatures.keys()], mailboxes, "only the managed ids, keyed as given");
  // A relative or symlinked spelling of a root is still managed, as for every managed operation,
  // and signs the same directory as the canonical id (a signature holds the directory's content,
  // not its path, so equality shows the same directory was listed).
  const link = join(ws.dir, "linked-mailboxes");
  symlinkSync(ws.mailboxRoot, link);
  const viaLink = join(link, relative(ws.mailboxRoot, mailboxes[1]!));
  const viaRelative = relative(process.cwd(), mailboxes[2]!);
  const spelled = ws.store.contentSignatures([viaLink, viaRelative]);
  assert.equal(spelled.get(viaLink), signatures.get(mailboxes[1]!));
  assert.equal(spelled.get(viaRelative), signatures.get(mailboxes[2]!));
});

// Mutation tried: comparing the parent unresolved (no realpath). Fails: the swapped root's ids are
// present.
test("contentSignatures leaves out every id once the mailbox root is swapped for a symlink (#355)", () => {
  const mailboxes = threeMailboxes();
  // Built before the swap: a store built after it would take the link's target as its root.
  const store = storeOnWorkspace();
  const peer = store.peerInbox("peer-session");
  const moved = join(ws.dir, "moved-mailboxes");
  renameSync(ws.mailboxRoot, moved);
  symlinkSync(moved, ws.mailboxRoot);
  assert.deepEqual([...store.contentSignatures([...mailboxes, peer]).keys()], [peer]);
});

// Mutation tried: no memo of a parent that failed to resolve (the per-id catch still keeps the
// call from throwing). Fails: three attempts on the root, not one.
test("contentSignatures leaves out the ids of a parent that cannot be resolved, and does not throw (#355)", (t) => {
  const mailboxes = threeMailboxes();
  const peer = ws.store.peerInbox("peer-session");
  const root = dirname(mailboxes[0]!);
  let attempts = 0;
  mockRealpath(t, (original, path) => {
    if (path === root) attempts += 1;
    if (path === root)
      throw Object.assign(new Error(`EACCES: permission denied, realpath '${root}'`), {
        code: "EACCES",
      });
    return original(path);
  });
  try {
    assert.deepEqual([...ws.store.contentSignatures([...mailboxes, peer]).keys()], [peer]);
    assert.equal(attempts, 1, "a failed parent is not resolved again in the same call");
  } finally {
    restore(t);
  }
});

// Mutation tried: no catch around one id's signature. Fails: the call throws.
test("contentSignatures leaves out a mailbox it cannot list, and signs the rest (#355)", (t) => {
  const mailboxes = threeMailboxes();
  const original = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
    if (String(args[0]) === mailboxes[1])
      throw Object.assign(new Error("EIO: i/o error, scandir"), { code: "EIO" });
    return (original as (...a: unknown[]) => unknown)(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(
      [...ws.store.contentSignatures(mailboxes).keys()],
      [mailboxes[0], mailboxes[2]],
    );
  } finally {
    restore(t);
  }
});

test("a mailbox's signature changes with a record, a processed mark and a state write, and not otherwise (#355)", async () => {
  const [box, other] = threeMailboxes();
  const sign = () => {
    const signatures = ws.store.contentSignatures([box!, other!]);
    return [signatures.get(box!), signatures.get(other!)];
  };
  const seen = new Set<string | undefined>();
  const changed = (what: string, otherBefore: string | undefined) => {
    const [mine, theirs] = sign();
    assert.ok(!seen.has(mine), `${what} changes the signature`);
    assert.equal(theirs, otherBefore, `${what} leaves another mailbox's signature alone`);
    seen.add(mine);
  };
  const [first, otherSignature] = sign();
  seen.add(first);
  assert.deepEqual(sign(), [first, otherSignature], "control: unchanged, the same signature");
  await ws.store.append(box!, "request", request(1));
  changed("a record", otherSignature);
  await ws.store.markProcessed(box!, "child", request(1).id);
  changed("a processed mark", otherSignature);
  ws.clock.advance(1);
  ws.store.writeState(
    box!,
    agentState({ scopeId: "scope-session", label: "a", updatedAt: ws.clock.now() + 1 }),
  );
  changed("a state write", otherSignature);
});
