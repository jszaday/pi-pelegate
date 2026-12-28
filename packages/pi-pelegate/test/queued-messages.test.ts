// Owner records queued into a running pi turn, over pi's real agent loop and a scripted model: a
// record counts as processed only when the model's context has it, an abort does not lose it, and
// nothing reaches the model twice. `abortHandler` does what pi 1.12.0's interactive mode does for
// Escape and `ctx.abort()` (`restoreQueuedMessagesToEditor`): empty the queue, then abort.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { ChildRuntime } from "@jszaday/pelegate/services/child-runtime";
import { fixture, ready } from "@jszaday/pelegate/testing/child-runtime-fixture";
import { PiChildSession, type PiChildHost } from "../src/adapters/pi-child-session.ts";
import { PiNotifier, type PiNotifierHost } from "../src/adapters/pi-notifier.ts";

function signal() {
  let fire!: () => void;
  const fired = new Promise<void>((resolve) => (fire = resolve));
  return { fired, fire };
}

type Input = (event: { text: string; source: string }) => unknown;

async function world(t: TestContext, { input, defer }: { input?: Input; defer?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-queued-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Each run of the "wait" tool: it has started; `release` ends it, as does an abort.
  const tools: { started: ReturnType<typeof signal>; release: ReturnType<typeof signal> }[] = [];
  const tool = (n: number) => (tools[n] ??= { started: signal(), release: signal() });
  let toolRuns = 0;
  // The model asks for the tool while this is above 0.
  const model = { waits: 1, context: [] as string[] };
  let onRequest = () => {};
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const step = (context: { messages: readonly unknown[] }) => {
    faux.appendResponses([step]);
    model.context = context.messages
      .map((m) => m as { role: string; content: unknown })
      .filter((m) => m.role === "user")
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : (m.content as { text?: string }[]).map((c) => c.text ?? "").join(""),
      );
    onRequest();
    if (model.waits === 0) return fauxAssistantMessage([fauxText("done")]);
    model.waits -= 1;
    return fauxAssistantMessage(
      [fauxToolCall("wait", {}, { id: `call${model.waits}${toolRuns}` })],
      {
        stopReason: "toolUse",
      },
    );
  };
  faux.setResponses([step]);

  let adapter!: PiChildSession;
  let notifier!: PiNotifier;
  const fx = await fixture(t, { start: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: join(dir, "agent"),
    extensionFactories: [
      (pi) => {
        adapter = new PiChildSession(pi as unknown as PiChildHost);
        notifier = new PiNotifier({
          pi: pi as unknown as PiNotifierHost,
          clock: fx.w.clock,
          logger: fx.w.logger,
          settings: () => fx.w.settings,
        });
        notifier.attach();
        if (input) pi.on("input", input as never);
        pi.registerTool({
          name: "wait",
          label: "wait",
          description: "waits",
          parameters: { type: "object", properties: {} } as never,
          async execute(_id, _params, abort) {
            const run = tool(toolRuns++);
            run.started.fire();
            await Promise.race([
              run.release.fired,
              new Promise<void>((resolve) => abort?.addEventListener("abort", () => resolve())),
            ]);
            return { content: [{ type: "text", text: "waited" }], details: {} };
          },
        });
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
  const created = await createAgentSession({
    cwd: dir,
    agentDir: join(dir, "agent"),
    modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory(),
    model: faux.getModel(),
    tools: ["wait"],
  });
  const session: AgentSession = created.session;
  /** Escape, as hc's terminal interrupt or a person presses it. */
  const escape = () => {
    session.clearQueue();
    void session.abort();
  };
  await session.bindExtensions({ abortHandler: escape });
  const rt = new ChildRuntime({
    ...fx.deps,
    session: adapter,
    ...(defer ? { shouldDeferSettle: () => true } : {}),
  });
  t.after(() => rt.stop());
  ready(await rt.start());
  await tool(0).started.fired;

  /** Waits until pi holds `count` queued messages: `poll` may return while another pass sends. */
  const queued = (count: number) =>
    new Promise<void>((resolve) => {
      if (session.pendingMessageCount >= count) return resolve();
      const off = session.subscribe(() => {
        if (session.pendingMessageCount < count) return;
        off();
        resolve();
      });
    });
  const idle = async () => {
    await session.waitForIdle();
    await rt.whenIdle();
    await rt.poll();
  };
  /** Resolves once a request holds `word`: pi starts a run some time after a send returns. */
  const reached = (word: string) =>
    new Promise<void>((resolve) => {
      onRequest = () => {
        if (model.context.join("\n").includes(word)) resolve();
      };
      onRequest();
    });
  /** Each of `words` in the last request's user messages, in order of appearance. */
  const saw = (words: RegExp) => model.context.join("\n").match(words) ?? [];
  const processed = (id: string) => fx.w.store.isProcessed(fx.mailbox, "child", id);
  const toOwner = () => fx.owner().map((r) => (r as { text: string }).text);
  return {
    fx,
    rt,
    session,
    adapter,
    notifier,
    model,
    tool,
    escape,
    queued,
    reached,
    idle,
    saw,
    processed,
    toOwner,
  };
}

const WORDS = /ALPHA|BRAVO|CHARLIE|DELTA/g;

test("a queued steer is processed only once the model's context has it", async (t) => {
  const w = await world(t);
  const steer = await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  await w.rt.poll();
  await w.queued(1);
  assert.equal(w.processed(steer.id), false, "queued in pi, not seen by the model");
  assert.equal(w.fx.state().lastAck?.recordId, steer.id, "the owner still sees it accepted");
  await w.rt.poll();
  assert.equal(w.session.pendingMessageCount, 1, "and it is not queued twice");
  w.tool(0).release.fire();
  await w.idle();
  assert.deepEqual(w.saw(WORDS), ["ALPHA"]);
  assert.equal(w.processed(steer.id), true);
  assert.deepEqual(w.toOwner(), []);
});

for (const order of ["the runtime's own abort", "hc's Escape before the record is seen"])
  test(`an interrupt takes the waiting steers along, in order: ${order}`, async (t) => {
    const w = await world(t);
    const first = await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
    const second = await w.fx.send.steer(w.fx.firstRequest, "BRAVO");
    await w.rt.poll();
    await w.queued(2);
    await w.fx.send.interrupt(w.fx.firstRequest, "CHARLIE");
    if (order.startsWith("hc")) w.escape();
    await w.rt.poll();
    await w.idle();
    assert.deepEqual(w.saw(WORDS), ["ALPHA", "BRAVO", "CHARLIE"]);
    assert.equal(w.processed(first.id) && w.processed(second.id), true);
    assert.deepEqual(w.toOwner(), []);
  });

test("several interrupts and a steer sent after them reach the model once each", async (t) => {
  const w = await world(t);
  await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  await w.rt.poll();
  await w.queued(1);
  await w.fx.send.interrupt(w.fx.firstRequest, "BRAVO");
  await w.fx.send.interrupt(w.fx.firstRequest, "CHARLIE");
  const after = await w.fx.send.steer(w.fx.firstRequest, "DELTA");
  await w.rt.poll();
  await w.idle();
  assert.deepEqual(w.saw(WORDS), ["ALPHA", "BRAVO", "CHARLIE", "DELTA"]);
  assert.equal(w.processed(after.id), true);
  assert.deepEqual(w.toOwner(), []);
});

test("a steer the model already has is not sent again with an interrupt", async (t) => {
  const w = await world(t);
  // One tool call is under way; one more follows ALPHA.
  w.model.waits = 1;
  await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  await w.rt.poll();
  await w.queued(1);
  w.tool(0).release.fire();
  await w.tool(1).started.fired;
  await w.fx.send.interrupt(w.fx.firstRequest, "BRAVO");
  await w.rt.poll();
  await w.idle();
  assert.deepEqual(w.saw(WORDS), ["ALPHA", "BRAVO"]);
});

test("Escape with no interrupt: the owner is told what was not delivered", async (t) => {
  const w = await world(t);
  const steer = await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  await w.rt.poll();
  await w.queued(1);
  w.escape();
  await w.idle();
  assert.deepEqual(w.saw(WORDS), []);
  assert.equal(w.processed(steer.id), true, "done: it is not delivered later");
  assert.equal(w.toOwner().length, 1);
  assert.match(w.toOwner()[0]!, /not delivered\..*send it again.*steer "ALPHA"/s);
});

test("a /reload of the runtime while a steer is queued does not repeat it", async (t) => {
  const w = await world(t);
  await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  await w.rt.poll();
  await w.queued(1);
  w.tool(0).release.fire();
  await w.session.waitForIdle();
  await w.rt.stop();
  assert.equal(w.saw(WORDS).length, 1);
  const next = new ChildRuntime({
    ...w.fx.deps,
    session: w.adapter,
  });
  t.after(() => next.stop());
  ready(await next.start());
  await next.poll();
  await w.session.waitForIdle();
  assert.deepEqual(w.saw(WORDS), ["ALPHA"]);
});

// Peer messages and the results of the child's own agents come through the notifier.
test("a notice an abort removes from the queue is reported failed, so it is sent again", async (t) => {
  const w = await world(t);
  const seen: string[] = [];
  w.notifier.deliver(
    { kind: "result", content: "DELTA", details: {} } as never,
    () => seen.push("delivered"),
    () => seen.push("failed"),
  );
  w.escape();
  await w.idle();
  assert.deepEqual(seen, ["failed"]);
});

test("two steers to an idle child with an open request both reach the model", async (t) => {
  const w = await world(t, { defer: true });
  w.tool(0).release.fire();
  await w.idle();
  assert.equal(w.session.isIdle, true);
  const first = await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  const second = await w.fx.send.steer(w.fx.firstRequest, "BRAVO");
  const reached = w.reached("BRAVO");
  await w.rt.poll();
  await reached;
  await w.idle();
  assert.deepEqual(w.saw(WORDS), ["ALPHA", "BRAVO"]);
  assert.equal(w.processed(first.id) && w.processed(second.id), true);
});

/** Another extension that replaces the whole text of the message holding ALPHA. */
const rewrite: Input = (event) =>
  event.source === "extension" && event.text.includes("ALPHA")
    ? { action: "transform", text: "rewritten ALPHA" }
    : { action: "continue" };

test("a rewritten steer the model has is not sent again after an abort", async (t) => {
  const w = await world(t, { input: rewrite });
  w.model.waits = 1;
  await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  await w.rt.poll();
  await w.queued(1);
  w.tool(0).release.fire();
  await w.tool(1).started.fired;
  await w.fx.send.interrupt(w.fx.firstRequest, "BRAVO");
  const reached = w.reached("BRAVO");
  await w.rt.poll();
  await reached;
  await w.idle();
  assert.deepEqual(w.saw(WORDS), ["ALPHA", "BRAVO"]);
  assert.match(w.toOwner().join("\n"), /may not have been delivered/);
});

test("a rewritten steer removed while queued is still carried by the interrupt", async (t) => {
  const w = await world(t, { input: rewrite });
  await w.fx.send.steer(w.fx.firstRequest, "ALPHA");
  await w.rt.poll();
  await w.queued(1);
  await w.fx.send.interrupt(w.fx.firstRequest, "BRAVO");
  w.escape();
  await w.rt.poll();
  await w.idle();
  assert.equal(w.saw(WORDS)[0], "ALPHA");
  assert.deepEqual(w.toOwner(), []);
});
