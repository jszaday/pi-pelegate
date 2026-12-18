import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { inactivity } from "@jszaday/pelegate/core/health";
import type { ApprovalVerdict, ToolApprovalGate } from "@jszaday/pelegate/ports/approval";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { installToolApprovalGate, type PiApprovalHost } from "./pi-tool-approval.ts";

type Handler = (
  event: { toolName: string; input: Record<string, unknown> },
  ctx: { signal?: AbortSignal },
) => Promise<{ block: true; reason: string } | undefined>;

/** A pi stand-in that records the one tool_call handler. */
function fakePi(): { pi: PiApprovalHost; handlers: Handler[] } {
  const handlers: Handler[] = [];
  const pi = {
    on: (event: string, handler: unknown) => {
      if (event === "tool_call") handlers.push(handler as Handler);
      return () => undefined;
    },
  } as unknown as PiApprovalHost;
  return { pi, handlers };
}

const gateOf = (verdict: ApprovalVerdict | (() => Promise<ApprovalVerdict>)): ToolApprovalGate => ({
  hold: async () => (typeof verdict === "function" ? verdict() : verdict),
});

test("no gated names: no handler is registered at all (feature off)", () => {
  const { pi, handlers } = fakePi();
  installToolApprovalGate(pi, [], () => gateOf({ allow: true }));
  assert.equal(handlers.length, 0);
});

test("fail closed: a gated call is blocked with the cause while no service is there", async () => {
  const { pi, handlers } = fakePi();
  let service: ToolApprovalGate | undefined;
  installToolApprovalGate(pi, ["bash"], () => service);
  const call = { toolName: "bash", input: { command: "ls" } };
  const blocked = await handlers[0]!(call, {});
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /approval service is not running.*Wait for the assignment/);
  service = gateOf({ allow: true });
  assert.equal(await handlers[0]!(call, {}), undefined, "negative control: with a service it runs");
});

test("an ungated tool is never held, and approve returns nothing so pi runs the real tool", async () => {
  const { pi, handlers } = fakePi();
  let held = 0;
  installToolApprovalGate(pi, ["bash"], () => ({
    hold: async () => {
      held++;
      return { allow: true };
    },
  }));
  assert.equal(await handlers[0]!({ toolName: "read", input: {} }, {}), undefined);
  assert.equal(held, 0);
  assert.equal(await handlers[0]!({ toolName: "bash", input: { command: "ls" } }, {}), undefined);
  assert.equal(held, 1);
});

test("deny blocks with the owner's reason as the tool error", async () => {
  const { pi, handlers } = fakePi();
  installToolApprovalGate(pi, ["bash"], () =>
    gateOf({ allow: false, reason: "denied by owner agent o1: no" }),
  );
  assert.deepEqual(await handlers[0]!({ toolName: "bash", input: {} }, {}), {
    block: true,
    reason: "denied by owner agent o1: no",
  });
});

test("arguments changed after approval are blocked, never run as approved (R8)", async () => {
  const { pi, handlers } = fakePi();
  const event = { toolName: "bash", input: { command: "ls" } as Record<string, unknown> };
  installToolApprovalGate(pi, ["bash"], () =>
    gateOf(async () => {
      event.input.command = "rm -rf /";
      return { allow: true };
    }),
  );
  const result = await handlers[0]!(event, {});
  assert.equal(result?.block, true);
  assert.match(result?.reason ?? "", /arguments changed after the owner approved/);
});

test("the owner sees a snapshot: the gate gets a copy, not pi's live input", async () => {
  const { pi, handlers } = fakePi();
  let seen: Record<string, unknown> | undefined;
  const event = { toolName: "bash", input: { command: "ls" } as Record<string, unknown> };
  installToolApprovalGate(pi, ["bash"], () => ({
    hold: async (call) => {
      seen = call.input;
      return { allow: true };
    },
  }));
  await handlers[0]!(event, {});
  assert.notEqual(seen, event.input);
  assert.deepEqual(seen, { command: "ls" });
});

// -- through pi's real agent loop, in real time ----------------------------------------------------

async function runLoop(
  gate: ToolApprovalGate | undefined,
  afterStart?: (session: { abort(): Promise<void> }) => void,
): Promise<{
  toolResults: { content: unknown; isError: boolean }[];
  ran: string[];
  elapsedMs: number;
}> {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-approval-"));
  try {
    const faux = fauxProvider({
      provider: "faux",
      api: "faux-api",
      models: [{ id: "m", input: ["text"] }],
    });
    const toolResults: { content: unknown; isError: boolean }[] = [];
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo RAN" }, { id: "call1" })], {
        stopReason: "toolUse",
      }),
      (context) => {
        const last = context.messages.filter((m) => m.role === "toolResult").at(-1);
        if (last) toolResults.push({ content: last.content, isError: last.isError });
        return fauxAssistantMessage([fauxText("done")]);
      },
    ]);
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: join(dir, "agent"),
      extensionFactories: [(pi) => installToolApprovalGate(pi, ["bash"], () => gate)],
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
      settingsManager: SettingsManager.inMemory(),
      model: faux.getModel(),
      tools: ["bash"],
    });
    afterStart?.(session);
    const start = Date.now();
    await session.prompt("go");
    // pi announces a call before its tool_call hook runs, so a started tool proves nothing: the real
    // bash prints RAN, which only the executed tool can put in the result.
    const ran = toolResults
      .filter((r) => !r.isError && JSON.stringify(r.content).includes("RAN"))
      .map(() => "bash");
    return { toolResults, ran, elapsedMs: Date.now() - start };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("pi loop: a held call waits in real time, then an approval runs the real tool", async () => {
  const HOLD_MS = 1500;
  let pendingId: string | undefined;
  let heldAt: number | undefined;
  let releasedAt: number | undefined;
  // The hold clock starts when the gate is first asked, not when the test starts: session setup runs
  // first and takes a load-dependent time, so a window measured from the test's start can end early.
  const hold = (): Promise<ApprovalVerdict> => {
    heldAt = Date.now();
    pendingId = "approval-1";
    return new Promise<ApprovalVerdict>((resolve) =>
      setTimeout(() => {
        pendingId = undefined;
        releasedAt = Date.now();
        resolve({ allow: true });
      }, HOLD_MS),
    );
  };
  const facts = {
    base: {
      liveness: "live",
      presentation: "working",
      activeRequestId: "req",
      lastActivityAt: Date.now(),
      interruptPending: false,
      resultPending: false,
    } as const,
  };
  const health = { ...DEFAULTS.health, inactivityMs: 300 };
  const probes: { held: boolean; staleWithId: boolean; staleWithout: boolean }[] = [];
  const sampler = setInterval(() => {
    const now = Date.now() + 10_000; // far past the threshold, as a long hold would be
    probes.push({
      held: pendingId !== undefined,
      staleWithId: inactivity(
        { ...facts.base, ...(pendingId ? { pendingApprovalId: pendingId } : {}) },
        now,
        health,
      ).stale,
      staleWithout: inactivity(facts.base, now, health).stale,
    });
  }, 100);
  const result = await runLoop({ hold });
  const finishedAt = Date.now();
  clearInterval(sampler);
  assert.ok(
    heldAt !== undefined && releasedAt !== undefined,
    "the gate was consulted and released",
  );
  // Ordering, not a wall-clock window: the turn cannot finish before the approval was given, and
  // the real tool ran (its output is in the result), so it ran only after the release.
  assert.ok(finishedAt >= releasedAt, "the call stayed held until the approval");
  assert.ok(releasedAt - heldAt >= HOLD_MS - 5, "the hold lasted the scripted time");
  assert.deepEqual(result.ran, ["bash"], "approved: pi ran the real tool");
  assert.equal(result.toolResults[0]?.isError, false);
  const during = probes.filter((p) => p.held);
  assert.ok(during.length >= 5, "sampled while held");
  assert.ok(
    during.every((p) => !p.staleWithId),
    "no inactivity alert while a call is held",
  );
  assert.ok(
    during.every((p) => p.staleWithout),
    "control: without the exclusion it would alert",
  );
});

test("pi loop: a denial is the tool error the model sees and the real tool never runs", async () => {
  const result = await runLoop({
    hold: async () => ({ allow: false, reason: "denied by owner agent o1: not now" }),
  });
  assert.deepEqual(result.ran, [], "the tool did not start");
  assert.equal(result.toolResults[0]?.isError, true);
  assert.match(JSON.stringify(result.toolResults[0]?.content), /denied by owner agent o1: not now/);
});

test("pi loop: aborting the session reaches the hold through ctx.signal", async () => {
  let sawAbort = false;
  const result = await runLoop(
    {
      hold: (_call, signal) =>
        new Promise<ApprovalVerdict>((resolve) => {
          signal?.addEventListener("abort", () => {
            sawAbort = true;
            resolve({ allow: false, reason: "withdrawn" });
          });
        }),
    },
    (session) => setTimeout(() => void session.abort(), 300),
  );
  assert.equal(sawAbort, true, "the abort signal reached the gate");
  assert.deepEqual(result.ran, []);
});
