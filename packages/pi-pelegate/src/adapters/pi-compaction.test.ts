// Messages that arrive while pi compacts on request or summarizes a branch (#385), against pi's real
// AgentSession with a scripted model: a stand-in for pi could only repeat our reading of it.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@jszaday/pelegate/testing/fake-clock";
import { CapturingLogger } from "@jszaday/pelegate/testing/service-harness";
import { settingsWith } from "@jszaday/pelegate/testing/store-fixtures";
import { PiChildSession } from "./pi-child-session.ts";
import { PiNotifier } from "./pi-notifier.ts";

const NOTICE = "CHILD RESULT";
const FILLER = "word ".repeat(400);

/** A gate the scripted model waits at: `reached` resolves once a call is held there. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return { open, reached, wait: () => (arrive(), opened) };
}

async function world(t: TestContext, contextWindow = 200_000) {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-compaction-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = new FakeClock(0);
  const settings = settingsWith();
  const calls: ("summary" | "turn")[] = [];
  const errors: string[] = [];
  let failNext = false;
  let hold: ReturnType<typeof gate> | undefined;
  let notifier!: PiNotifier;
  let child!: PiChildSession;

  const faux = fauxProvider({
    models: [{ id: "faux-1", contextWindow, maxTokens: 1000 }],
  });
  faux.setResponses(
    Array.from(
      { length: 12 },
      () => async (context: { systemPrompt?: unknown; messages: unknown }) => {
        // The system prompt of pi's own summarization requests.
        const summary = /summarization assistant/.test(JSON.stringify(context));
        calls.push(summary ? "summary" : "turn");
        const held = hold;
        hold = undefined;
        await held?.wait();
        if (failNext) {
          failNext = false;
          return fauxAssistantMessage([], { stopReason: "error", errorMessage: "bad request" });
        }
        return fauxAssistantMessage([fauxText(summary ? "the gist" : FILLER)]);
      },
    ),
  );
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: join(dir, "agent"),
    extensionFactories: [
      (pi: ExtensionAPI) => {
        notifier = new PiNotifier({
          pi,
          clock,
          logger: new CapturingLogger(),
          settings: () => settings,
        });
        notifier.attach();
        child = new PiChildSession(pi);
      },
    ],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, "agent", "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey("faux", "dummy");
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: join(dir, "agent"),
    modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 100 } }),
    model: faux.getModel(),
    tools: [],
  });
  t.after(() => session.dispose());
  await session.bindExtensions({ onError: (error) => errors.push(error.error) });
  await session.prompt(`one ${FILLER}`);
  await session.prompt(`two ${FILLER}`);
  calls.length = 0;

  const receipts: string[] = [];
  return {
    session,
    clock,
    calls,
    errors,
    receipts,
    child: () => child,
    recheckMs: settings.mailbox.busyRecheckMs,
    /** Holds the next model call; await `reached` to be in the middle of it. */
    holdNextCall: () => (hold = gate()),
    failHeldCall: () => (failNext = true),
    deliver: () =>
      notifier.deliver(
        { kind: "result", content: NOTICE, from: "worker", details: { ref: "result:worker#1" } },
        () => receipts.push("delivered"),
        () => receipts.push("failed"),
      ),
    /** The model's current context: each message's role, and which of them carry the notice. */
    context: () =>
      session.sessionManager
        .buildSessionContext()
        .messages.map((m) => (JSON.stringify(m).includes(NOTICE) ? "NOTICE" : m.role)),
  };
}

/**
 * Lets everything a wrongly started turn needs run before an absence is asserted. Counted in event-loop
 * turns, not time, so load changes nothing: the session and the scripted model are in memory, and a turn
 * started by a send reaches the model within one turn (checked by breaking the hold: it then fails).
 * pi's `waitForIdle` is no help here, since it also waits for the held compaction itself.
 */
const SETTLE_TURNS = 50;
async function reachModel(): Promise<void> {
  for (let i = 0; i < SETTLE_TURNS; i++) await new Promise((resolve) => setImmediate(resolve));
}

const firstReply = (session: Awaited<ReturnType<typeof world>>["session"]) =>
  session.sessionManager
    .getBranch()
    .find((e) => e.type === "message" && e.message.role === "assistant")!.id;

test("#385: a notice during /compact waits, then wakes the session on the compacted context", async (t) => {
  const w = await world(t);
  const summary = w.holdNextCall();
  const compaction = w.session.compact();
  await summary.reached;
  w.deliver();
  w.clock.advance(w.recheckMs * 10);
  await reachModel();
  assert.deepEqual(w.calls, ["summary"], "no turn runs beside the compaction");
  assert.deepEqual(w.receipts, []);
  summary.open();
  await compaction;
  assert.ok(!w.calls.includes("turn"));

  w.clock.advance(w.recheckMs);
  await w.session.waitForIdle();
  assert.deepEqual(w.receipts, ["delivered"]);
  assert.equal(w.calls.filter((c) => c === "turn").length, 1, "one turn, after the compaction");
  const context = w.context();
  assert.ok(context.includes("compactionSummary"));
  assert.equal(context.filter((m) => m === "NOTICE").length, 1);
  assert.ok(context.indexOf("NOTICE") > context.indexOf("compactionSummary"));
});

test("#385: a cancelled /compact releases the held notice", async (t) => {
  const w = await world(t);
  const summary = w.holdNextCall();
  const compaction = assert.rejects(w.session.compact());
  await summary.reached;
  w.deliver();
  w.session.abortCompaction();
  summary.open();
  await compaction;
  assert.deepEqual(w.receipts, []);
  w.clock.advance(w.recheckMs);
  await w.session.waitForIdle();
  assert.deepEqual(w.receipts, ["delivered"]);
  assert.ok(!w.context().includes("compactionSummary"));
});

test("#385: a failed /compact releases the held notice", async (t) => {
  const w = await world(t);
  const summary = w.holdNextCall();
  const compaction = assert.rejects(w.session.compact(), /bad request/);
  await summary.reached;
  w.deliver();
  w.failHeldCall();
  summary.open();
  await compaction;
  assert.deepEqual(w.receipts, []);
  w.clock.advance(w.recheckMs);
  await w.session.waitForIdle();
  assert.deepEqual(w.receipts, ["delivered"]);
});

test("#385: a notice during a /tree summary reaches the new branch", async (t) => {
  const w = await world(t);
  const summary = w.holdNextCall();
  const navigation = w.session.navigateTree(firstReply(w.session), { summarize: true });
  await summary.reached;
  w.deliver();
  w.clock.advance(w.recheckMs * 10);
  await reachModel();
  assert.deepEqual(w.calls, ["summary"]);
  summary.open();
  await navigation;
  w.clock.advance(w.recheckMs);
  await w.session.waitForIdle();
  assert.deepEqual(w.receipts, ["delivered"]);
  const context = w.context();
  assert.ok(context.includes("branchSummary"));
  assert.equal(context.filter((m) => m === "NOTICE").length, 1, "not left on the old branch");
});

test("#385 negative control: a notice during a run is steered into it without waiting", async (t) => {
  const w = await world(t);
  const turn = w.holdNextCall();
  const run = w.session.prompt("three");
  await turn.reached;
  w.deliver();
  turn.open();
  await run;
  assert.deepEqual(w.receipts, ["delivered"], "the clock never moved");
  assert.deepEqual(w.calls, ["turn", "turn"]);
});

test("#385: a child takes no message while pi would refuse it, and does before, during a run and after", async (t) => {
  const w = await world(t);
  const child = w.child();
  assert.equal(child.canTakeMessage(), true);

  const turn = w.holdNextCall();
  const run = w.session.prompt("three");
  await turn.reached;
  assert.equal(child.canTakeMessage(), true, "a run queues it");
  turn.open();
  await run;

  const summary = w.holdNextCall();
  const compaction = w.session.compact();
  await summary.reached;
  assert.equal(child.canTakeMessage(), false);
  // Why it matters: the call returns, and only pi's error handler hears of the refusal.
  child.sendUserMessage("refused", "prompt");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(w.errors.join(), /compaction is in progress/);
  summary.open();
  await compaction;
  assert.equal(child.canTakeMessage(), true);

  const branch = w.holdNextCall();
  const navigation = w.session.navigateTree(firstReply(w.session), { summarize: true });
  await branch.reached;
  assert.equal(child.canTakeMessage(), false);
  branch.open();
  await navigation;
  assert.equal(child.canTakeMessage(), true);
});

test("#385 negative control: a notice during a run's own automatic compaction is queued into that run", async (t) => {
  // pi compacts above the window less its 16384 reserved tokens: past the two replies `world` makes,
  // within the third.
  const w = await world(t, 19_200);
  const reasons: string[] = [];
  w.session.subscribe((e) => {
    if (e.type === "compaction_start") reasons.push(e.reason);
  });
  const turn = w.holdNextCall();
  const run = w.session.prompt(`three ${FILLER}`);
  await turn.reached;
  const summary = w.holdNextCall();
  turn.open();
  await summary.reached;
  assert.deepEqual(reasons, ["threshold"]);
  assert.equal(w.calls.at(-1), "summary");
  w.deliver();
  summary.open();
  await run;
  assert.deepEqual(w.receipts, ["delivered"], "the clock never moved");
});
