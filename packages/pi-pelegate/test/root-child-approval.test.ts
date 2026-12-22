// End to end through the real launch path (#235): a definition's approvalTools reach the child as
// launch arguments and PELEGATE_APPROVAL_TOOLS, the child root arms pi's tool_call gate, the owner
// is asked through the mailbox and answers with answer_tool_call.

import assert from "node:assert/strict";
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

test('approvalTools "*": gates the owner\'s tools, and not those an agent holds behind approval', async (t) => {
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
  // mid holds bash and deploy only behind the root's approval, so it cannot approve them for leaf.
  assert.equal(nested!.isError, false, nested!.text);
  assert.equal(children.get("leaf")!.env.PELEGATE_APPROVAL_TOOLS, "read,todo");
  assert.match(nested!.text, /need approval for them yourself: bash, deploy\./);
});
