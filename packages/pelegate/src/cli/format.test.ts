import assert from "node:assert/strict";
import test from "node:test";
import { errorText, renderNotice, renderOutcome, renderWhoami } from "./format.ts";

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
