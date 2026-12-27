// End to end through the real launch path (#235): a definition's approvalTools reach the child as
// launch arguments and PELEGATE_APPROVAL_TOOLS, the child root arms pi's tool_call gate, the owner
// is asked through the mailbox and answers with answer_tool_call.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

type Gate = (
  event: { type: "tool_call"; toolName: string; input: Record<string, unknown> },
  ctx: unknown,
) => Promise<{ block?: boolean; reason?: string } | undefined>;

const gateOf = (child: RootProcess): Gate => {
  const handlers = child.pi.handlers.get("tool_call") ?? [];
  assert.equal(handlers.length, 1, "one tool_call gate");
  return (event, ctx) => handlers[0]!(event, ctx as never) as ReturnType<Gate>;
};
const call = (toolName: string, input: Record<string, unknown> = { command: "ls" }) => ({
  type: "tool_call" as const,
  toolName,
  input,
});

test("a gated call is held, the owner is told with the args, and an approval releases it", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("ops", { tools: ["read"], approvalTools: ["bash"] });
  let child: RootProcess | undefined;
  let blockedBeforeReady: { block?: boolean; reason?: string } | undefined;
  world.beforeStart = (process) => {
    if (process.role !== "child") return;
    child = process;
    // Fail closed: the runtime has not started, so the gated call is blocked with the cause.
    void gateOf(process)(call("bash"), process.pi.ctx).then((r) => (blockedBeforeReady = r));
  };
  world.script = () => undefined; // the child keeps its assignment open
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "ops", task: "build" }));
  await world.until(() => child !== undefined && blockedBeforeReady !== undefined);
  assert.equal(blockedBeforeReady?.block, true);
  assert.match(blockedBeforeReady?.reason ?? "", /approval service is not running/);

  const proc = child!;
  assert.match(
    proc.argv.join(" "),
    /--tools read,[^ ]*,?bash|--tools [^ ]*bash/,
    "bash is in the tools",
  );
  assert.equal(proc.env.PELEGATE_APPROVAL_TOOLS, "bash");

  // An ungated tool never reaches the gate's service.
  assert.equal(await gateOf(proc)(call("read", { path: "a" }), proc.pi.ctx), undefined);

  let verdict: Awaited<ReturnType<Gate>> | "pending" = "pending";
  void gateOf(proc)(call("bash", { command: "make deploy" }), proc.pi.ctx).then(
    (r) => (verdict = r),
  );
  await world.until(() => owner.pi.messageTexts().some((m) => m.includes("make deploy")));
  const notice = owner.pi.messageTexts().find((m) => m.includes("make deploy"))!;
  assert.match(notice, /kind="approval"/);
  const id = /approvalId ([0-9a-f-]{36})/.exec(notice)?.[1];
  assert.ok(id, notice);
  assert.equal(verdict, "pending", "the call waits for the owner");

  const answered = await world.drive(
    owner.pi.callTool("answer_tool_call", { agent: "ops", decision: "approve", approvalId: id }),
  );
  assert.equal(
    (answered as { isError?: boolean }).isError ?? false,
    false,
    JSON.stringify(answered),
  );
  await world.until(() => verdict !== "pending");
  assert.equal(verdict, undefined, "approved: pi would run the real tool");
});

test("a denial blocks the call with the owner's reason; feature off registers no gate", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("ops", { approvalTools: ["bash"] });
  world.writeDefinition("plain", {});
  const children = new Map<string, RootProcess>();
  world.beforeStart = (process) => {
    if (process.role === "child") children.set(process.label!, process);
  };
  const owner = await world.startOwner();
  await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "ops", task: "a", label: "ops" }),
  );
  await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "plain", task: "b", label: "plain" }),
  );
  await world.until(() => children.size === 2);
  assert.equal(children.get("plain")!.pi.handlers.get("tool_call"), undefined, "no gate when off");
  assert.equal(children.get("plain")!.env.PELEGATE_APPROVAL_TOOLS, undefined);

  const ops = children.get("ops")!;
  let verdict: Awaited<ReturnType<Gate>> | "pending" = "pending";
  void gateOf(ops)(call("bash", { command: "rm -rf /" }), ops.pi.ctx).then((r) => (verdict = r));
  await world.until(() => owner.pi.messageTexts().some((m) => m.includes("rm -rf /")));
  const notice = owner.pi.messageTexts().find((m) => m.includes("rm -rf /"))!;
  const id = /approvalId ([0-9a-f-]{36})/.exec(notice)![1]!;
  await world.drive(
    owner.pi.callTool("answer_tool_call", {
      agent: "ops",
      decision: "deny",
      approvalId: id,
      reason: "never run that",
    }),
  );
  await world.until(() => verdict !== "pending");
  assert.equal((verdict as { block?: boolean }).block, true);
  assert.match(
    (verdict as { reason?: string }).reason ?? "",
    /denied by owner agent .*: never run that/,
  );
  // A second answer to the same call is refused with the cause.
  const again = (await world.drive(
    owner.pi.callTool("answer_tool_call", { agent: "ops", decision: "approve", approvalId: id }),
  )) as { isError?: boolean; text?: string };
  assert.equal(again.isError, true);
});

test('approvalTools "*": gates what the owner holds, tools it needs approval for itself included', async (t) => {
  const world = rootWorld(t);
  world.writeSettings({ tools: { namePrefix: "pg_" } });
  world.writeDefinition("mid", { tools: ["read"], approvalTools: ["*"], agents: ["leaf"] });
  world.writeDefinition("leaf", { tools: ["ls"], approvalTools: ["*"] });
  const children = new Map<string, RootProcess>();
  world.beforeStart = (process) => {
    // Another extension's tools; pi would also activate the names a child's --tools holds.
    if (process.role === "owner") process.pi.active.push("read", "bash", "deploy");
    else {
      children.set(process.label!, process);
      process.pi.active.push("read", "bash", "deploy", "todo");
    }
  };
  let nested: { text: string; isError: boolean; details: unknown } | undefined;
  world.script = async (child) => {
    if (child.label !== "mid") return;
    nested = await child.pi.callTool("pg_delegate_agent", { definition: "leaf", task: "go" });
  };
  const owner = await world.startOwner();
  const launched = (await world.drive(
    owner.pi.callTool("pg_delegate_agent", { definition: "mid", task: "go" }),
  )) as { text: string; details: { approvalExpansion?: unknown } };
  // No pelegate tool (prefixed) is offered, whoever holds it.
  assert.match(
    launched.text,
    /approval \("\*"\): its calls to bash, deploy wait for your answer\./,
  );
  assert.deepEqual(launched.details.approvalExpansion, {
    gated: ["bash", "deploy"],
    ownerGated: [],
    unusable: [],
  });
  await world.until(() => nested !== undefined);
  assert.equal(children.get("mid")!.env.PELEGATE_APPROVAL_TOOLS, "bash,deploy");
  // mid holds bash and deploy only behind the root's approval; approving them for leaf asks the root.
  assert.equal(nested!.isError, false, nested!.text);
  assert.equal(children.get("leaf")!.env.PELEGATE_APPROVAL_TOOLS, "read,bash,deploy,todo");
  assert.match(nested!.text, /You need approval yourself for bash, deploy, so approving/);
});

// -- three levels (#403) ---------------------------------------------------------------------------

type Verdict = Awaited<ReturnType<Gate>> | "pending";

/** root, mid and leaf; leaf's bash is gated. `callBash` makes leaf call it; `ask` waits for a notice. */
async function threeLevels(
  t: Parameters<typeof rootWorld>[0],
  mid: Record<string, unknown>,
  leafApproval = ["bash"],
) {
  const world = rootWorld(t);
  world.writeDefinition("mid", { ...mid, agents: ["leaf"] });
  world.writeDefinition("leaf", { tools: ["ls"], approvalTools: leafApproval });
  const children = new Map<string, RootProcess>();
  world.beforeStart = (process) => {
    if (process.role === "child") {
      children.set(process.label!, process);
      // What pi activates from --tools.
      const at = process.argv.indexOf("--tools");
      process.pi.active = process.argv[at + 1]!.split(",");
    }
  };
  let launched = false;
  let leafWorks = false;
  world.script = async (child) => {
    leafWorks ||= child.label === "leaf";
    if (child.label !== "mid" || launched) return;
    launched = true;
    await child.pi.callTool("delegate_agent", { definition: "leaf", task: "go" });
    child.reply("waiting for leaf"); // Held back while leaf is open; notices reach the idle session.
  };
  const root = await world.startOwner();
  await world.drive(root.pi.callTool("delegate_agent", { definition: "mid", task: "go" }));
  await world.until(() => leafWorks);
  const midProcess = children.get("mid")!;
  const leaf = children.get("leaf")!;
  const callBash = (command: string) => {
    const held: { verdict: Verdict } = { verdict: "pending" };
    void gateOf(leaf)(call("bash", { command }), leaf.pi.ctx).then((r) => (held.verdict = r));
    return held;
  };
  const ask = async (who: RootProcess, command: string) => {
    const find = () => who.pi.messageTexts().find((m) => m.includes(command));
    await world.until(() => find() !== undefined);
    const text = find()!;
    return { text, approvalId: /approvalId ([0-9a-f-]{36})/.exec(text)![1]! };
  };
  const answer = (who: RootProcess, params: Record<string, unknown>) =>
    who.pi.callTool("answer_tool_call", params);
  return { world, root, mid: midProcess, leaf, callBash, ask, answer };
}

for (const [name, definition, leafApproval] of [
  // "*" gates bash for leaf because the middle agent holds it, though only behind approval (#405).
  ["needs approval for bash itself", { tools: ["read"], approvalTools: ["bash"] }, ["*"]],
  ["has no bash at all", { tools: ["read"] }, ["bash"]],
] as const)
  test(`a middle agent that ${name} cannot approve its child's call alone`, async (t) => {
    const l = await threeLevels(t, definition, [...leafApproval]);
    const held = l.callBash("make deploy");
    const atMid = await l.ask(l.mid, "make deploy");
    let midDone: { text: string; isError: boolean } | undefined;
    void l
      .answer(l.mid, {
        agent: "leaf",
        decision: "approve",
        approvalId: atMid.approvalId,
        scope: "run",
      })
      .then((r) => (midDone = r));
    const atRoot = await l.ask(l.root, "make deploy");
    assert.match(atRoot.text, /agent "leaf" below it wants to run bash/);
    assert.match(atRoot.text, /definition is leaf/);
    assert.match(atRoot.text, /Scope run lets "mid" decide bash for the agents below it/);
    const seen = (await l.world.drive(l.root.pi.callTool("inspect_agent", { agent: "mid" }))) as {
      text: string;
    };
    assert.match(seen.text, /Holds a tool call of agent "leaf" below it \(definition leaf, /);
    assert.equal(held.verdict, "pending", "the root has not decided");
    assert.equal(midDone, undefined, "nor has the middle agent's answer been written");
    await l.world.drive(
      l.answer(l.root, { agent: "mid", decision: "approve", approvalId: atRoot.approvalId }),
    );
    await l.world.until(() => held.verdict !== "pending" && midDone !== undefined);
    assert.equal(held.verdict, undefined, "approved: pi runs the call");
    assert.equal(midDone!.isError, false, midDone!.text);
    assert.match(midDone!.text, /approved this call only, so the scope is once/);

    // The root denies the next one: the middle agent is told, and leaf still waits for it.
    const next = l.callBash("rm -rf build");
    const second = await l.ask(l.mid, "rm -rf build");
    let refused: { text: string; isError: boolean } | undefined;
    void l
      .answer(l.mid, { agent: "leaf", decision: "approve", approvalId: second.approvalId })
      .then((r) => (refused = r));
    const up = await l.ask(l.root, "rm -rf build");
    await l.world.drive(
      l.answer(l.root, {
        agent: "mid",
        decision: "deny",
        approvalId: up.approvalId,
        reason: "keep it",
      }),
    );
    await l.world.until(() => refused !== undefined);
    assert.equal(refused!.isError, true);
    assert.match(refused!.text, /denied by owner agent .*: "keep it"/);
    assert.equal(next.verdict, "pending");
    await l.world.drive(
      l.answer(l.mid, { agent: "leaf", decision: "deny", approvalId: second.approvalId }),
    );
    await l.world.until(() => next.verdict !== "pending");
    assert.equal((next.verdict as { block?: boolean }).block, true);
  });

test("a run grant from the root covers the level below, and withdrawing it reaches that level", async (t) => {
  const l = await threeLevels(t, { tools: ["read"] });
  const first = l.callBash("step one");
  const atMid = await l.ask(l.mid, "step one");
  void l.answer(l.mid, {
    agent: "leaf",
    decision: "approve",
    approvalId: atMid.approvalId,
    scope: "run",
  });
  const atRoot = await l.ask(l.root, "step one");
  await l.world.drive(
    l.answer(l.root, {
      agent: "mid",
      decision: "approve",
      approvalId: atRoot.approvalId,
      scope: "run",
    }),
  );
  await l.world.until(() => first.verdict !== "pending");
  const second = l.callBash("step two");
  await l.world.until(() => second.verdict !== "pending");
  assert.equal(second.verdict, undefined, "granted for the assignment: nobody is asked");

  // An unreadable mailbox in the scope could be an agent that holds the grant: the root is told.
  const corrupt = join(l.world.agentDir, "pelegate", "mailboxes", "f".repeat(32));
  mkdirSync(corrupt, { recursive: true });
  writeFileSync(join(corrupt, "state.json"), "{");
  const revoked = await l.world.drive(
    l.answer(l.root, { agent: "mid", decision: "revoke", tool: "bash" }),
  );
  assert.equal((revoked as { isError: boolean }).isError, false);
  let third: { verdict: Verdict } | undefined;
  // The revoke reaches leaf through mid's mailbox pass; after it, a call is held again.
  await l.world.until(() => {
    if (third === undefined || third.verdict === undefined) third = l.callBash("step three");
    return l.mid.pi.messageTexts().some((m) => m.includes("step three"));
  });
  assert.equal(third!.verdict, "pending");
  const told = () =>
    l.root.pi.messageTexts().some((m) => m.includes("below it may still have one"));
  await l.world.until(told);
});

test("a middle agent with bash of its own approves alone", async (t) => {
  const l = await threeLevels(t, { tools: ["read", "bash"] });
  const held = l.callBash("make");
  const atMid = await l.ask(l.mid, "make");
  await l.world.drive(
    l.answer(l.mid, { agent: "leaf", decision: "approve", approvalId: atMid.approvalId }),
  );
  await l.world.until(() => held.verdict !== "pending");
  assert.equal(held.verdict, undefined);
  assert.equal(
    l.root.pi.messageTexts().some((m) => m.includes("make")),
    false,
    "the root was not asked",
  );
});

test("a middle agent interrupted while it waits for the root approves nothing", async (t) => {
  const l = await threeLevels(t, { tools: ["read"] });
  const held = l.callBash("make");
  const atMid = await l.ask(l.mid, "make");
  const abort = new AbortController();
  const waiting = l.mid.pi.callTool(
    "answer_tool_call",
    { agent: "leaf", decision: "approve", approvalId: atMid.approvalId },
    abort.signal,
  );
  const atRoot = await l.ask(l.root, "make");
  abort.abort();
  const result = await l.world.drive(waiting);
  assert.equal(result.isError, true);
  assert.match(result.text, /interrupted or stopped/);
  const late = (await l.world.drive(
    l.answer(l.root, { agent: "mid", decision: "approve", approvalId: atRoot.approvalId }),
  )) as { isError: boolean };
  assert.equal(late.isError, true, "the root's answer comes too late");
  assert.equal(held.verdict, "pending");
});
