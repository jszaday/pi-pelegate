// Child-runtime tests, split from child-runtime.test.ts to keep each file well under the per-file timeout (#296).
import assert from "node:assert/strict";
import test from "node:test";
import { OWNER_SESSION_ID, SCOPE_ID } from "../../test/support/service-harness.ts";
import { inactivity } from "../core/health.ts";
import { settle } from "../../test/support/status-world.ts";
import { fixture, LABEL, ready, RUN } from "../../test/support/child-runtime-fixture.ts";

// ---- owner approval of gated tool calls (#235) ------------------------------------------------

const APPROVAL_CALL = { toolName: "bash", input: { command: "echo hi" } };

/** Starts a hold and lets it write its request; returns the pending verdict and the approval id. */
async function holdCall(fx: Awaited<ReturnType<typeof fixture>>, signal?: AbortSignal) {
  const verdict = fx.rt.hold(APPROVAL_CALL, signal);
  await settle();
  const pending = fx.state().pendingApproval;
  assert.ok(pending, "the call is held and the state says so");
  return { verdict, id: pending.id };
}

async function answerCall(
  fx: Awaited<ReturnType<typeof fixture>>,
  approvalId: string,
  patch: Record<string, unknown> = {},
): Promise<string> {
  const record = {
    version: 1 as const,
    id: fx.w.ids.uuid(),
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    createdAt: fx.w.clock.now(),
    kind: "approvalAnswer" as const,
    requestId: fx.firstRequest,
    decision: "approve" as const,
    approvalId,
    decidedBy: "owner-session",
    ...patch,
  };
  await fx.w.store.append(fx.mailbox, "approvalAnswer", record as never);
  return record.id;
}

const requests = (fx: Awaited<ReturnType<typeof fixture>>) =>
  fx.w.store.list(fx.mailbox, ["approvalRequest"]).map((s) => s.record);

test("approval: a held call writes a request with the full args and the state field, then an approval releases it", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict, id } = await holdCall(fx);
  const [asked] = requests(fx);
  assert.equal(asked?.id, id);
  assert.deepEqual(asked?.args, { command: "echo hi" });
  assert.equal(asked?.requestId, fx.firstRequest);
  assert.equal(fx.state().pendingApproval?.tool, "bash");
  await answerCall(fx, id, { scope: "once" });
  await fx.rt.poll();
  assert.deepEqual(await verdict, { allow: true });
  const s = fx.state();
  assert.equal(s.pendingApproval, undefined);
  assert.equal(s.lastApproval?.outcome, "approved");
  assert.equal(s.lastApproval?.decidedBy, "owner-session");
  assert.equal(s.approvalGrants, undefined, "once leaves no grant");
  assert.equal(s.lastAck?.accepted, true);
  assert.equal(fx.session.injections.length, 1, "an answer is never injected into the session");
});

test("approval #425: an answer releases its call once although no mark can be saved", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict, id } = await holdCall(fx);
  const real = fx.w.store.markProcessed.bind(fx.w.store);
  fx.w.store.markProcessed = async () => {
    throw new Error("the mark could not be saved");
  };
  await fx.send.steer(fx.firstRequest, "adjust");
  await fx.rt.poll();
  const answer = await answerCall(fx, id, { scope: "once" });
  await fx.rt.poll();
  assert.deepEqual(await verdict, { allow: true });
  const { childRetryMs } = fx.rt.effectiveSettings().mailbox;
  await fx.w.clock.advanceAsync(childRetryMs * 3);
  assert.equal(fx.state().lastAck?.recordId, answer);
  assert.equal(fx.state().lastAck?.accepted, true, "a retry does not turn it into a refusal");
  fx.w.store.markProcessed = real;
  await fx.w.clock.advanceAsync(childRetryMs);
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", answer), true);
});

test("approval R2: an answer is not held behind an earlier queued prompt-type record", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const { verdict, id } = await holdCall(fx);
  const queued = await fx.send.request("a second assignment");
  await answerCall(fx, id);
  await fx.rt.poll();
  assert.deepEqual(await verdict, { allow: true }, "the answer passed the queued request");
  assert.equal(
    fx.w.store.isProcessed(fx.mailbox, "child", queued),
    false,
    "the request still waits",
  );
  assert.equal(fx.session.injections.length, 1);
});

test("approval: a denial reaches the model with the reason and names the owner agent", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict, id } = await holdCall(fx);
  await answerCall(fx, id, { decision: "deny", reason: "not in this repo" });
  await fx.rt.poll();
  const result = await verdict;
  assert.equal(result.allow, false);
  assert.match(
    result.allow ? "" : result.reason,
    /denied by owner agent owner-session: not in this repo/,
  );
  assert.equal(fx.state().lastApproval?.outcome, "denied");
});

test("approval: a run-scoped approval grants later calls until revoked, and a new assignment clears it", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict, id } = await holdCall(fx);
  await answerCall(fx, id, { scope: "run" });
  await fx.rt.poll();
  await verdict;
  assert.deepEqual(fx.state().approvalGrants, ["bash"]);
  assert.deepEqual(await fx.rt.hold(APPROVAL_CALL), { allow: true }, "no new request");
  assert.equal(requests(fx).length, 1);
  await answerCall(fx, "", { decision: "revoke", toolName: "bash", approvalId: undefined });
  await fx.rt.poll();
  assert.equal(fx.state().approvalGrants, undefined);
  const again = await holdCall(fx);
  assert.equal(requests(fx).length, 2, "after the revoke the call asks again");
  await answerCall(fx, again.id, { scope: "run" });
  await fx.rt.poll();
  await again.verdict;
  assert.deepEqual(fx.state().approvalGrants, ["bash"]);
  await fx.settle();
  assert.equal(fx.state().approvalGrants, undefined, "settling the assignment clears the grants");
});

test("approval: an unanswered call is denied at approval.waitMs, the owner is told, and nothing is killed", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict } = await holdCall(fx);
  const { waitMs } = fx.rt.effectiveSettings().approval;
  await fx.w.clock.advanceAsync(waitMs);
  const result = await verdict;
  assert.equal(result.allow, false);
  assert.match(
    result.allow ? "" : result.reason,
    /did not answer within \d+s \(approval\.waitMs\)/,
  );
  assert.equal(fx.state().lastApproval?.outcome, "expired");
  assert.equal(fx.state().pendingApproval, undefined);
  assert.match(fx.owner().at(-1)?.text ?? "", /^Attention: .*bash.*not stopped/);
  assert.equal(fx.state().lifecycle !== "exited", true, "the agent is not stopped");
  assert.deepEqual(
    fx.w.hc.calls.filter((c) => c.method === "terminal.kill" || c.method === "terminal.interrupt"),
    [],
    "the terminal is neither interrupted nor killed",
  );
});

test("approval: a late answer after the expiry is refused as stale and applies nothing", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict, id } = await holdCall(fx);
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().approval.waitMs);
  await verdict;
  const late = await answerCall(fx, id);
  await fx.rt.poll();
  const ack = fx.state().lastAck;
  assert.equal(ack?.recordId, late);
  assert.equal(ack?.accepted, false);
  assert.match(ack?.message ?? "", /already ended \(expired\)/);
  assert.equal(fx.state().approvalGrants, undefined);
});

test("approval: a state write that fails as the hold ends neither hangs the call nor lets a late answer in", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict, id } = await holdCall(fx);
  fx.faults.writeState = 1;
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().approval.waitMs);
  assert.equal(fx.faults.writeState, 0, "the write that ends the hold failed");
  assert.equal((await verdict).allow, false, "the call still ends");
  assert.equal(fx.state().pendingApproval?.id, id, "the state still shows it held");
  const late = await answerCall(fx, id, { scope: "run" });
  await fx.rt.poll();
  assert.equal(fx.state().lastAck?.recordId, late);
  assert.equal(fx.state().lastAck?.accepted, false, "the owner hears that it was too late");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", late), true, "and it is not retried");
  assert.equal(fx.state().approvalGrants, undefined);
});

test("approval: a duplicate answer is refused once the first settled the call", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict, id } = await holdCall(fx);
  await answerCall(fx, id, { decision: "deny", reason: "no" });
  await fx.rt.poll();
  assert.equal((await verdict).allow, false, "the first answer won");
  const second = await answerCall(fx, id, { decision: "approve", scope: "run" });
  await fx.rt.poll();
  assert.equal(fx.state().lastAck?.recordId, second);
  assert.equal(fx.state().lastAck?.accepted, false);
  assert.match(
    fx.state().lastAck?.message ?? "",
    /already ended \(denied by owner agent owner-session\)/,
  );
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", second), true);
  assert.equal(fx.state().approvalGrants, undefined, "the late approval granted nothing");
});

test("approval R7: an interrupt aborts the hold, the request is withdrawn and a late answer is stale", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const abort = new AbortController();
  const { verdict, id } = await holdCall(fx, abort.signal);
  await fx.send.interrupt(fx.firstRequest, "stop and do this instead");
  await fx.rt.poll();
  const result = await verdict;
  assert.equal(result.allow, false);
  assert.match(result.allow ? "" : result.reason, /cancelled.*withdrawn/);
  assert.equal(fx.state().pendingApproval, undefined);
  assert.equal(fx.state().lastApproval?.outcome, "withdrawn");
  await answerCall(fx, id);
  await fx.rt.poll();
  assert.equal(fx.state().lastAck?.accepted, false);
  assert.match(fx.state().lastAck?.message ?? "", /withdrawn/);
});

test("approval R7: a steer is delivered while a call is held, and stop withdraws the hold", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { verdict } = await holdCall(fx);
  const steer = await fx.send.steer(fx.firstRequest, "also check the tests");
  await fx.rt.poll();
  assert.ok(fx.session.injections.some((i) => i.text.includes("also check the tests")));
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", steer.id), true);
  assert.ok(fx.state().pendingApproval, "a steer does not release the call");
  await fx.rt.stop();
  const result = await verdict;
  assert.equal(result.allow, false);
  assert.equal(fx.state().pendingApproval, undefined);
});

test("approval R1: a held call never reads stale through the runtime's own state, far past inactivityMs (the exclusion itself is pinned in core/health.test.ts)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const { verdict } = await holdCall(fx);
  const { inactivityMs } = fx.rt.effectiveSettings().health;
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  const facts = () => ({
    liveness: "live" as const,
    presentation: "working" as const,
    activeRequestId: fx.state().activeRequestId,
    lastActivityAt: fx.state().lastActivityAt,
    interruptPending: false,
    resultPending: false,
    ...(fx.state().pendingApproval ? { pendingApprovalId: fx.state().pendingApproval!.id } : {}),
  });
  for (let at = 0; at < 3 * inactivityMs; at += pulse) {
    await fx.w.clock.advanceAsync(pulse);
    if (fx.state().pendingApproval === undefined) break; // the wait expired first
    assert.equal(inactivity(facts(), fx.w.clock.now(), { inactivityMs }).stale, false, `at ${at}`);
  }
  const { pendingApprovalId: _id, ...bare } = facts();
  assert.equal(
    inactivity(bare, fx.w.clock.now() + 3 * inactivityMs, { inactivityMs }).stale,
    true,
    "control: the same facts without the hold are stale",
  );
  fx.rt.stop().catch(() => undefined);
  await verdict;
});

test("approval: args over approval.argsMaxBytes are denied at once with the cause, writing nothing", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const { argsMaxBytes } = fx.rt.effectiveSettings().approval;
  const pending = fx.rt.hold({ toolName: "bash", input: { command: "x".repeat(argsMaxBytes) } });
  await settle();
  // Bounded: with the cap gone the call would wait for an owner forever, so fail instead of hanging.
  const held = fx.state().pendingApproval !== undefined;
  if (held) await fx.rt.stop();
  assert.equal(held, false, "an oversized call must be denied at once, not held");
  const verdict = await pending;
  assert.equal(verdict.allow, false);
  assert.match(verdict.allow ? "" : verdict.reason, /over the \d+-byte limit/);
  assert.deepEqual(requests(fx), []);
  assert.equal(fx.state().pendingApproval, undefined);
});

test("approval: a call before start or after settle is denied with the cause", async (t) => {
  const early = await fixture(t, { start: false });
  const before = await early.rt.hold(APPROVAL_CALL);
  assert.equal(before.allow, false);
  assert.match(before.allow ? "" : before.reason, /not running|no active assignment/);
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.settle();
  const after = await fx.rt.hold(APPROVAL_CALL);
  assert.equal(after.allow, false);
  assert.match(after.allow ? "" : after.reason, /no active assignment/);
});

test("approval: a restart that finds a held call in the state records it as withdrawn", async (t) => {
  const fx = await fixture(t, {
    state: {
      pendingApproval: { id: "55555555-5555-4555-8555-555555555555", tool: "bash", expiresAt: 1 },
    },
  });
  ready(fx.startup);
  assert.equal(fx.state().pendingApproval, undefined);
  assert.equal(fx.state().lastApproval?.id, "55555555-5555-4555-8555-555555555555");
  assert.equal(fx.state().lastApproval?.outcome, "withdrawn");
});

test("approval: a revoke is passed on before it is marked done, and the owner hears who was missed (#403)", async (t) => {
  const pending: boolean[] = [];
  let missed: string[] = [];
  let id = "";
  const fx = await fixture(t, {
    deps: {
      onRevoked: async (tool) => {
        assert.equal(tool, "bash");
        pending.push(!fx.w.store.isProcessed(fx.mailbox, "child", id));
        return missed;
      },
    },
  });
  ready(fx.startup);
  const revoke = async () => {
    id = await answerCall(fx, "", { decision: "revoke", toolName: "bash", approvalId: undefined });
    await fx.rt.poll();
    assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", id), true);
  };
  const told = () =>
    fx.w.store.list(fx.mailbox, ["ownerMessage"]).map((r) => (r.record as { text: string }).text);
  await revoke();
  assert.deepEqual(told(), [], "negative control: everyone was reached");
  missed = ['agent "leaf": disk full'];
  await revoke();
  assert.deepEqual(pending, [true, true]);
  assert.equal(told().length, 1);
  assert.match(told()[0]!, /withdrew bash.*may still have one.*agent "leaf": disk full/);
});
