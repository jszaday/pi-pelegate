import assert from "node:assert/strict";
import test from "node:test";
import {
  ADOPT_NOTICE,
  installLeftoverNotice,
  LEFTOVER_NOTICE_TYPE,
  STOP_ONLY_NOTICE,
  type NoticeHost,
} from "./pi-bg-leftovers.ts";
import type { HiddenMessage } from "./pi-child-session.ts";

interface Setup {
  policy?: string | undefined;
  active?: string[];
  /** What answers `pi-bg:query`; `null` is no answer. */
  reply?: unknown;
  visible?: boolean;
}

function setup(over: Setup = {}) {
  const starts: (() => HiddenMessage | undefined)[] = [];
  const providers: (() => HiddenMessage | undefined)[] = [];
  const reply = "reply" in over ? over.reply : { v: 1, running: [] };
  const pi = {
    getActiveTools: () => over.active ?? ["bash", "bg_adopt"],
    events: {
      emit: (_channel: string, query: unknown) => {
        if (reply !== null) (query as { reply?: unknown }).reply = reply;
      },
    },
  };
  const host: NoticeHost = {
    onRunStart: (provide) => starts.push(provide),
    onContext: (provide) => providers.push(provide),
    guidanceVisible: () => over.visible ?? false,
  };
  installLeftoverNotice(
    pi as unknown as Parameters<typeof installLeftoverNotice>[0],
    "policy" in over ? over.policy : "stop",
    "s",
    host,
  );
  const run = () => starts[0]?.();
  return { run, providers };
}

test("#58: a child with stop, pi-bg and bg_adopt is told once, and again after compaction", () => {
  const { run, providers } = setup();
  const message = {
    customType: LEFTOVER_NOTICE_TYPE,
    content: ADOPT_NOTICE,
    details: { sessionId: "s" },
  };
  assert.deepEqual(run(), message);
  assert.equal(run(), undefined);
  assert.deepEqual(providers[0]?.(), message);
  assert.match(ADOPT_NOTICE, /may be stopped.*detached.*server.*bg_adopt.*session ends/u);
});

test("#58: without an active bg_adopt the notice does not name it", () => {
  assert.equal(setup({ active: ["bash"] }).run()?.content, STOP_ONLY_NOTICE);
  assert.doesNotMatch(STOP_ONLY_NOTICE, /bg_adopt|adopt/u);
});

test("#58: without the stop policy nothing is said", () => {
  for (const policy of [undefined, "", "report", "nonsense"])
    assert.equal(setup({ policy }).run(), undefined, String(policy));
});

test("#58: without an answer from pi-bg nothing is said, whatever tools are named", () => {
  for (const reply of [null, { v: 2, running: [] }, { v: 1 }])
    assert.equal(setup({ reply }).run(), undefined, JSON.stringify(reply));
});

test("#58: a resumed session that holds the notice gets no second copy", () => {
  const { run, providers } = setup({ visible: true });
  assert.equal(run(), undefined);
  assert.equal(providers.length, 1);
});
