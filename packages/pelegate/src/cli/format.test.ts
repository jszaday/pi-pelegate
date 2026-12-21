import assert from "node:assert/strict";
import test from "node:test";
import { errorText, peersText, renderNotice, renderOutcome, renderWhoami } from "./format.ts";

const who = { peerId: "p", name: "n", cwd: "/w", agentDir: "/a", socketPath: "/s" };

test("whoami text says peers are unavailable without a terminal; JSON omits the field", () => {
  assert.match(renderWhoami(who, "text").stdout!, /Terminal: none \(not running inside hc/);
  assert.equal(JSON.parse(renderWhoami(who, "json").stdout!).terminalId, undefined);
  assert.match(renderWhoami({ ...who, terminalId: "t1" }, "text").stdout!, /Terminal: t1/);
});

test("error text is cause, action, code, on stderr in text mode and inside the outcome in JSON", () => {
  const error = { code: "invalid_request", message: "bad", action: "fix it" } as const;
  assert.equal(errorText(error), "bad\nAction: fix it\n(code: invalid_request)");
  const failed = { ok: false, error } as const;
  assert.deepEqual(
    renderOutcome(failed, "text", () => "x"),
    { stderr: errorText(error) },
  );
  assert.equal(JSON.parse(renderOutcome(failed, "json", () => "x").stdout!).error.action, "fix it");
});

test("notice: text is the bare envelope, JSON carries from and details", () => {
  const notice = {
    kind: "peerMessage",
    from: "bob",
    content: "<pelegate>hi</pelegate>",
    details: { a: 1 },
  } as const;
  assert.equal(renderNotice(notice, "text").stdout, notice.content);
  assert.deepEqual(JSON.parse(renderNotice(notice, "json").stdout!), notice);
});

test("peers text names a peer's machine and the machines that are not connected (#378)", () => {
  const local = { sessionId: "s-1", name: "near", cwd: "/w", terminalId: "t1" };
  const remote = { ...local, sessionId: "s-2", terminalId: "laptop/t1", machine: "laptop" };
  assert.equal(
    peersText({ peers: [local, remote], disconnected: [{ name: "server", state: "connecting" }] }),
    [
      "Peer sessions (2):",
      '- "near": session s-1, cwd /w, terminal t1',
      '- "near": session s-2, cwd /w, terminal laptop/t1, on machine "laptop" (cannot be messaged)',
      'Machines not connected, so their peers are not listed: "server" (connecting).',
    ].join("\n"),
  );
});
