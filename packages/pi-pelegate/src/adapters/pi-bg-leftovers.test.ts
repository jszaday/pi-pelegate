import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSessionProjection,
  type ExtensionContext,
  type SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  ADOPT_NOTICE,
  installLeftoverNotice,
  LEFTOVER_NOTICE_TYPE,
  STOP_ONLY_NOTICE,
} from "./pi-bg-leftovers.ts";
import { PiChildSession, type PiChildHost } from "./pi-child-session.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Message = { role: string; customType?: string; content?: unknown };

interface Setup {
  policy?: string | undefined;
  active?: string[];
  /** What answers `pi-bg:query`; `null` is no answer. */
  reply?: unknown;
  /** The session a resumed child starts from. */
  manager?: SessionManager;
}

/** A child session over pi's own session tree, so compaction drops entries as pi does. */
function setup(over: Setup = {}) {
  const manager = over.manager ?? SessionManager.inMemory();
  const handlers = new Map<string, Handler>();
  /** Messages sent during a turn, which pi stores when the turn ends. */
  const pending: { customType: string; content: string; details: unknown }[] = [];
  const reply = "reply" in over ? over.reply : { v: 1, running: [] };
  const store = (m: (typeof pending)[number]) =>
    manager.appendCustomMessageEntry(m.customType, m.content, false, m.details);
  const pi = {
    on: (name: string, handler: Handler) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    sendMessage: (message: (typeof pending)[number]) => pending.push(message),
    getActiveTools: () => over.active ?? ["bash", "bg_adopt"],
    events: {
      emit: (_channel: string, query: unknown) => {
        if (reply !== null) (query as { reply?: unknown }).reply = reply;
      },
    },
  };
  const ctx = { sessionManager: manager } as unknown as ExtensionContext;
  const session = new PiChildSession(pi as unknown as PiChildHost);
  installLeftoverNotice(
    pi as unknown as Parameters<typeof installLeftoverNotice>[0],
    "policy" in over ? over.policy : "stop",
    "s",
    session.notices,
  );
  const history = () =>
    buildSessionProjection(manager.getBranch() as SessionEntry[]).messages as Message[];
  const notices = (messages: Message[]) =>
    messages.filter((m) => m.customType === LEFTOVER_NOTICE_TYPE).map((m) => m.content);
  const user = () => manager.appendMessage({ role: "user", content: "go", timestamp: 0 });
  return {
    manager,
    handlers,
    user,
    /** Starts a run, storing what the handler returns; returns the notices now in history. */
    start: () => {
      user();
      const answer = handlers.get("before_agent_start")?.({}, ctx) as
        | { message?: (typeof pending)[number] }
        | undefined;
      if (answer?.message) store(answer.message);
      return notices(history());
    },
    /** One model request: the notices it carries. The turn's end stores what was sent. */
    request: () => {
      const messages = history();
      const answer = handlers.get("context")?.({ messages }, ctx) as
        | { messages: Message[] }
        | undefined;
      pending.splice(0).forEach(store);
      return notices(answer?.messages ?? messages);
    },
    stored: () => notices(history()),
    compact: () => manager.appendCompaction("summary", user(), 1000),
  };
}

test("#58: a child with stop, pi-bg and bg_adopt is told once", () => {
  const child = setup();
  assert.deepEqual(child.start(), [ADOPT_NOTICE]);
  assert.deepEqual(child.request(), [ADOPT_NOTICE]);
  assert.deepEqual(child.request(), [ADOPT_NOTICE]);
  assert.deepEqual(child.start(), [ADOPT_NOTICE]);
  assert.match(ADOPT_NOTICE, /may be stopped.*detached.*server.*bg_adopt.*session ends/u);
});

test("#58: a compaction inside a run stores one new copy, from the next request on", () => {
  const child = setup();
  child.start();
  child.compact();
  assert.deepEqual(child.stored(), []);
  assert.deepEqual(child.request(), [ADOPT_NOTICE]);
  assert.deepEqual(child.stored(), [ADOPT_NOTICE]);
  assert.deepEqual(child.request(), [ADOPT_NOTICE]);
  assert.deepEqual(child.stored(), [ADOPT_NOTICE]);
});

test("#58: a compaction between runs is made up at the next run start", () => {
  const child = setup();
  child.start();
  child.compact();
  assert.deepEqual(child.start(), [ADOPT_NOTICE]);
  assert.deepEqual(child.request(), [ADOPT_NOTICE]);
});

test("#58: a resumed child whose bg_adopt changed sees only the notice for its tools", () => {
  for (const [before, after, expected] of [
    [["bash"], ["bash", "bg_adopt"], ADOPT_NOTICE],
    [["bash", "bg_adopt"], ["bash"], STOP_ONLY_NOTICE],
  ] as const) {
    const first = setup({ active: [...before] });
    first.start();
    const resumed = setup({ active: [...after], manager: first.manager });
    resumed.start();
    assert.deepEqual(resumed.request(), [expected]);
    assert.deepEqual(resumed.request(), [expected]);
    // The older text stays in history; one new copy joins it.
    assert.equal(resumed.stored().length, 2);
  }
});

test("#58: a resumed session that holds the notice gets no second copy", () => {
  const first = setup();
  first.start();
  const resumed = setup({ manager: first.manager });
  assert.deepEqual(resumed.start(), [ADOPT_NOTICE]);
});

test("#58: without an active bg_adopt the notice does not name it", () => {
  assert.deepEqual(setup({ active: ["bash"] }).start(), [STOP_ONLY_NOTICE]);
  assert.doesNotMatch(STOP_ONLY_NOTICE, /bg_adopt|adopt/u);
});

test("#58: without the stop policy nothing is said", () => {
  for (const policy of [undefined, "", "report", "nonsense"]) {
    const child = setup({ policy });
    assert.deepEqual(child.start(), [], String(policy));
    assert.deepEqual(child.request(), [], String(policy));
  }
});

test("#58: without an answer from pi-bg nothing is said, whatever tools are named", () => {
  for (const reply of [null, { v: 2, running: [] }, { v: 1 }]) {
    const child = setup({ reply });
    assert.deepEqual(child.start(), [], JSON.stringify(reply));
    assert.deepEqual(child.request(), [], JSON.stringify(reply));
  }
});
