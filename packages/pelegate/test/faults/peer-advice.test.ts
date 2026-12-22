// A peer inbox the store cannot read alerts the owner. The store's file errors end in advice for
// agent mailboxes (`stop_agent`), which cannot remove a peer inbox; peers.ts drops that advice but
// must keep the alternatives that apply to any file ("fix its permissions", "raise the limit").
// The oversize alert is the end-to-end case (negative control: with the old regex it lost its
// limit-setting alternative); the "or fix its permissions" form is unit-tested in peers.test.ts.

import assert from "node:assert/strict";
import { chmodSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { LABEL_PEER, LABEL_PEER_NAME } from "../../src/services/peers.ts";
import { ALICE, BOB, peerWorld, type PeerWorld, type Session } from "./support/peer-world.ts";

/** Alice leaves one message for Bob; returns the path of its record file in Bob's inbox. */
async function queued(p: PeerWorld, alice: Session, bob: Session): Promise<string> {
  await alice.svc.start();
  await bob.svc.start();
  await bob.svc.stop();
  await p.w.hc.label(bob.terminal!, { [LABEL_PEER]: BOB, [LABEL_PEER_NAME]: "bob" });
  const sent = await alice.svc.message({ peer: BOB, message: "m1" });
  assert.equal(sent.ok, true);
  const dir = join(p.inbox(BOB), "inbox");
  return join(
    dir,
    readdirSync(dir).find((n) => n.endsWith(".json"))!,
  );
}

test("peer inbox record with no read permission: the alert names the EACCES cause and file, with no stop_agent", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores the file mode this relies on");
  // The store's list() throws the raw fs error here, so no advice suffix reaches peers.ts; the
  // suffix form ("; ... or fix its permissions") is covered by the unit test in peers.test.ts.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  const file = await queued(p, alice, bob);
  chmodSync(file, 0o000);
  try {
    await bob.svc.start();
  } finally {
    chmodSync(file, 0o600);
  }
  assert.equal(bob.notifier.alerts.length, 1);
  const text = bob.notifier.alerts[0]!.text;
  assert.match(text, /EACCES/, text);
  assert.ok(text.includes(file.split("/").at(-1)!), "names the file");
  assert.match(text, /Delete the file it names/);
  assert.doesNotMatch(text, /stop_agent/);
});

test("oversize peer inbox record: the alert keeps the limit setting and drops stop_agent", async (t) => {
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  const file = await queued(p, alice, bob);
  writeFileSync(file, "x".repeat(p.settings.mailbox.protocolLimitBytes + 1));
  await bob.svc.start();
  assert.equal(bob.notifier.alerts.length, 1);
  const text = bob.notifier.alerts[0]!.text;
  assert.match(text, /over its limit/);
  assert.match(text, /raise the matching mailbox\.\*LimitBytes setting/, text);
  assert.match(text, /Delete the file it names/);
  assert.doesNotMatch(text, /stop_agent/);
});

test("peer inbox record damaged with no alternative advice: only the delete action remains (negative)", async (t) => {
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  const file = await queued(p, alice, bob);
  writeFileSync(file, "{not json");
  await bob.svc.start();
  const text = bob.notifier.alerts[0]!.text;
  assert.doesNotMatch(text, /stop_agent|permissions|LimitBytes/);
  assert.match(text, /Delete the file it names/);
});
