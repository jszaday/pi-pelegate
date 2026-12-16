import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  gateInput,
  makeToolContext,
  serviceError,
  settingsWith,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { PEER_GUIDANCE } from "@jszaday/pelegate/tools/list-peers";
import { messagePeer } from "@jszaday/pelegate/tools/message-peer";

test("message_peer: schema has peer and message, and round-trips", () => {
  const t = registerOne(messagePeer);
  assert.deepEqual(t.properties(), ["peer", "message"]);
  assertJsonRoundTrip(t.schema);
  assert.equal(t.tool.name, "message_peer");
  assert.deepEqual(t.tool.promptGuidelines, [PEER_GUIDANCE]);
  assert.match(PEER_GUIDANCE, /not broadcasts, progress updates or acknowledgments/);
});

test("message_peer: hidden when peers.enabled is false; negative control, shown when true", () => {
  const off = registerOne(messagePeer, {
    gate: gateInput(settingsWith((s) => (s.peers.enabled = false))),
  });
  assert.equal(off.pi.active.includes("message_peer"), false);
  assert.ok(registerOne(messagePeer).pi.active.includes("message_peer"));
});

test("message_peer: success passes the request and names the peer and record", async () => {
  const h = makeToolContext();
  const run = await registerOne(messagePeer, { ctx: h.ctx }).run({
    peer: "peer",
    message: "Is the schema frozen?",
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /^Message recorded for peer "peer"; any answer arrives as a message\.$/);
  assert.doesNotMatch(run.text, /s-2|5{8}-|poll/);
  assert.equal(run.details["recordId"], "55555555-5555-4555-8555-555555555555");
  assert.deepEqual(h.stubs.peers.callsOf("message")[0]![0], {
    peer: "peer",
    message: "Is the schema frozen?",
  });
});

test("message_peer: blank peer or message is invalid_request without calling the service", async () => {
  const h = makeToolContext();
  const t = registerOne(messagePeer, { ctx: h.ctx });
  const blankPeer = await t.run({ peer: "  ", message: "x" });
  assert.equal(blankPeer.isError, true);
  assert.match(blankPeer.text, /Parameter `peer` is invalid/);
  const blankMessage = await t.run({ peer: "bob", message: " \n" });
  assert.match(blankMessage.text, /Parameter `message` is invalid/);
  assert.equal(h.stubs.peers.callsOf("message").length, 0);
});

test("message_peer: an ambiguous name is formatted with the candidates and the action", async () => {
  const h = makeToolContext();
  h.stubs.peers.fail(
    "message",
    serviceError({
      code: "invalid_request",
      message:
        '2 live peers are named "twin": session s-3 in /a (terminal t-3); session s-4 in /b (terminal t-4).',
      action: "Call message_peer again with the session id of the peer you mean.",
    }),
  );
  const run = await registerOne(messagePeer, { ctx: h.ctx }).run({ peer: "twin", message: "x" });
  assert.equal(run.isError, true);
  assert.match(run.text, /session s-3 .* session s-4/);
  assert.match(run.text, /Action: Call message_peer again with the session id/);
});

test("message_peer: the tool's AbortSignal reaches the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(messagePeer, { ctx: h.ctx }).run(
    { peer: "p", message: "m" },
    controller.signal,
  );
  assert.equal(h.stubs.peers.callsOf("message")[0]![1], controller.signal);
});
