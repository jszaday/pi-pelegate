import assert from "node:assert/strict";
import test from "node:test";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import {
  ADOPT_NOTICE,
  announceLeftovers,
  LEFTOVER_NOTICE_TYPE,
  leftoverNotice,
  STOP_ONLY_NOTICE,
  WITHDRAWN_NOTICE,
  type NoticeHost,
} from "./pi-bg-leftovers.ts";
import type { HiddenMessage } from "./pi-child-session.ts";

const manifest = (version: string, name = "@jszaday/pi-bg") => JSON.stringify({ name, version });
const PACKAGE = "/pkg/pi-bg/package.json";

function notice(
  over: { policy?: string; tools?: string[]; active?: string[]; package?: string | undefined } = {},
) {
  const tools = over.tools ?? ["bash", "bg_adopt"];
  const pi = {
    getActiveTools: () => over.active ?? tools,
    getAllTools: () =>
      tools.map(
        (name) =>
          ({ name, sourceInfo: { path: "/pkg/pi-bg/src/index.ts" } }) as unknown as ToolInfo,
      ),
  };
  const text = "package" in over ? over.package : manifest("0.4.0");
  return leftoverNotice("policy" in over ? over.policy : "stop", pi, (path) =>
    path === PACKAGE ? text : undefined,
  );
}

test("#58: a child with stop and pi-bg's bg_adopt is told to adopt, detached processes included", () => {
  assert.equal(notice(), ADOPT_NOTICE);
  assert.equal(notice({ package: manifest("1.0.0") }), ADOPT_NOTICE);
  assert.match(ADOPT_NOTICE, /adopt it with bg_adopt.*detached.*server.*surviving/u);
});

test("#58: without the stop policy nothing is said", () => {
  for (const policy of [undefined, "", "report", "nonsense"])
    assert.equal(notice({ policy }), undefined, String(policy));
});

test("#58: a pi-bg before 0.4.0, an unreadable one and another extension are not spoken for", () => {
  for (const text of [manifest("0.3.0"), manifest("0.4.0", "other"), "not json", undefined])
    assert.equal(notice({ package: text }), undefined, String(text));
});

test("#58: without pi-bg nothing is said", () => {
  assert.equal(notice({ tools: ["read"] }), undefined);
});

test("#58: pi-bg without an active bg_adopt is only said to stop them", () => {
  assert.equal(notice({ tools: ["bash"] }), STOP_ONLY_NOTICE);
  assert.equal(notice({ active: ["bash"] }), STOP_ONLY_NOTICE);
  assert.doesNotMatch(STOP_ONLY_NOTICE, /bg_adopt|adopt/u);
});

function host(visible: boolean) {
  const sent: HiddenMessage[] = [];
  const providers: (() => HiddenMessage | undefined)[] = [];
  const value: NoticeHost = {
    onContext: (provide) => providers.push(provide),
    sendHidden: (message) => sent.push(message),
    guidanceVisible: () => visible,
  };
  return { value, sent, providers };
}

test("#58: the notice is stored and offered again for a request that lacks it", () => {
  const h = host(false);
  announceLeftovers(h.value, "s", ADOPT_NOTICE);
  const message = {
    customType: LEFTOVER_NOTICE_TYPE,
    content: ADOPT_NOTICE,
    details: { sessionId: "s" },
  };
  assert.deepEqual(h.sent, [message]);
  assert.deepEqual(h.providers[0]?.(), message);
});

test("#58: a resumed session that no longer stops withdraws the notice it holds, and only then", () => {
  const held = host(true);
  announceLeftovers(held.value, "s", undefined);
  assert.deepEqual(
    held.sent.map((m) => m.content),
    [WITHDRAWN_NOTICE],
  );
  const never = host(false);
  announceLeftovers(never.value, "s", undefined);
  assert.deepEqual([never.sent, never.providers], [[], []]);
});
