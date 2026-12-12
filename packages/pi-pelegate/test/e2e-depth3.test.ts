// End to end in one process: the owner root delegates, each child root delegates once more, and
// the innermost child (depth 3) answers with a haiku. Every result bubbles up one level at a time
// (each child relays what its own child reported), and the owner's session receives the haiku.
// The hc process spawn is faked by the root world; everything else is the production wiring.

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { KINDS } from "@jszaday/pelegate/kinds/registry";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { FileMailboxStore } from "@jszaday/pelegate/store/mailbox";
import { rootWorld, type RootProcess, type RootWorld } from "./support/root-world.ts";

const HAIKU = "Old pond, still water / a frog leaps into the deep / the sound of the splash";

/** A read-only view of the shared mailboxes, for the settle-barrier check. */
function mailboxes(world: RootWorld): FileMailboxStore {
  const root = join(world.agentDir, "pelegate");
  return new FileMailboxStore({
    mailboxRoot: join(root, "mailboxes"),
    peersRoot: join(root, "peers"),
    locksDir: join(root, "locks"),
    kinds: KINDS,
    settings: () => DEFAULTS,
    clock: world.clock,
  });
}

/**
 * The settle barrier: no agent is settled while a child of its own has a result it has not
 * consumed (or has no result yet). Returns the violations.
 */
function barrierViolations(store: FileMailboxStore): string[] {
  const { entries } = store.scan();
  const out: string[] = [];
  for (const parent of entries) {
    if (parent.state.lifecycle !== "settled") continue;
    for (const kid of entries) {
      if (kid.state.ownerSessionId !== parent.state.piSessionId) continue;
      const results = store.list(kid.mailbox, ["result"]);
      const consumed =
        results.length > 0 &&
        results.every((r) => store.isProcessed(kid.mailbox, "owner", r.record.id));
      if (!consumed) out.push(`${parent.state.label} settled before ${kid.state.label}'s result`);
    }
  }
  return out;
}

const liveAgents = (world: RootWorld) =>
  world.hc
    .list({ all: true })
    .then((l) =>
      l.terminals.filter((t) => t.state === "live" && t.labels["pelegate.run"] !== undefined),
    );

function renderWidget(proc: RootProcess): string {
  const widget = proc.pi.widgets.get("pelegate") as
    | ((tui: unknown, theme: unknown) => { render(width: number): string[] })
    | undefined;
  assert.ok(widget, "the owner widget is registered");
  return widget({ requestRender() {} }, undefined)
    .render(160)
    .join("\n");
}

test("a haiku written at depth 3 reaches the root owner through every level", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["relay", "poet"] });
  world.writeDefinition("poet", {});

  const delegated: string[] = [];
  world.script = async (child: RootProcess, text: string) => {
    if (child.depth >= 3) {
      child.reply(HAIKU);
      return;
    }
    const definition = child.depth === 2 ? "poet" : "relay";
    const out = await child.pi.callTool("delegate_agent", { definition, task: `level ${text}` });
    assert.equal(out.isError, false, out.text);
    delegated.push(`${child.label}->${definition}`);
    // The turn ends. A result that arrived during the tool call was steered into this turn, as pi
    // does for a notice while streaming; otherwise the model waits and its result is held back.
    const early = steered.get(child);
    child.reply(early === undefined ? "waiting for my agent" : `relayed: ${early}`);
  };
  // pi starts a turn for a notice on an idle session and steers it into a running one.
  const steered = new Map<RootProcess, string>();
  world.onNotice = (proc, content) => {
    if (proc.role !== "child") return;
    if (proc.pi.idle) proc.reply(`relayed: ${content}`);
    else steered.set(proc, content);
  };

  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "find me a haiku" }),
  );
  assert.equal(out.isError, false, out.text);

  const store = mailboxes(world);
  const violations: string[] = [];
  // The root footer, sampled while the chain runs: every level must show, nested (presence only).
  const frames: string[] = [];
  await world.until(() => {
    violations.push(...barrierViolations(store));
    frames.push(renderWidget(owner));
    return owner.pi.messageTexts().some((m) => m.includes(HAIKU));
  });
  assert.deepEqual(violations, [], "no level settles before its child's result is consumed");
  assert.deepEqual(world.failures, []);
  const depths = world.processes.filter((p) => p.role === "child").map((p) => p.depth);
  assert.deepEqual(depths, [1, 2, 3]);
  // Depth d draws its connector after 3 * (d - 1) columns of ancestor connectors.
  for (const child of world.processes.filter((p) => p.role === "child")) {
    const nested = new RegExp(
      `^.{${3 * (child.depth - 1)}}[├└]─ \\S+ \\S+ +${child.label}\\b`,
      "mu",
    );
    assert.ok(
      frames.some((frame) => nested.test(frame)),
      `the root footer never showed ${child.label} at depth ${child.depth}:\n${frames.at(-1)}`,
    );
  }
  assert.equal(delegated.length, 2);
  const results = owner.pi.messages.filter((m) => m.customType === "pelegate-result");
  assert.equal(results.length, 1, "the owner is told once, with the final answer");
  assert.ok(String(results[0]!.content).includes(HAIKU));
  // The intermediate "waiting" settles were held, not reported as results.
  assert.ok(!owner.pi.messageTexts().some((m) => m.includes("waiting for my agent")));
  // Each level passes its model on as provider/id, as pi's --model spells it (D1).
  for (const call of world.hc.callsTo("terminal.run").slice(1)) {
    const argv = call.params.argv as string[];
    assert.equal(argv[argv.indexOf("--model") + 1], "test/model", argv.join(" "));
  }
  // Close on result: every child terminal ends on its own, bottom-up as results are consumed,
  // with no stop_agent call. Bounded by closeOnResultDelayMs plus the stop grace per level.
  const { closeOnResultDelayMs, stopGraceMs } = DEFAULTS.delegation;
  const deadline = world.clock.now() + 3 * (closeOnResultDelayMs + stopGraceMs) + 5000;
  let live = await liveAgents(world);
  await world.until(() => {
    void liveAgents(world).then((l) => (live = l));
    return live.length === 0 || world.clock.now() > deadline;
  });
  assert.deepEqual(
    live.map((t) => t.labels["pelegate.label"]),
    [],
    "every child terminal closed by itself",
  );
  // The scripts never call stop_agent: each kill is a close on result, one per child.
  assert.equal(world.hc.callsTo("terminal.kill").length, 3);
  assert.deepEqual(violations, []);
  // The owner acknowledged its one child's result: no rows, and list_agents says it is hidden.
  await world.settle();
  world.clock.advance(DEFAULTS.ui.presentationMinIntervalMs);
  await world.settle();
  const widget = renderWidget(owner);
  assert.doesNotMatch(widget, /relay|◌|\?/, widget);
  const listing = await world.drive(owner.pi.callTool("list_agents", {}));
  assert.match(listing.text, /1 finished hidden/, listing.text);
  for (const p of world.processes)
    assert.deepEqual(p.logger.at("error"), [], `${p.label ?? "owner"} logged errors`);
});

test("a child whose result was consumed is shown as done, not settling or lost", async (t) => {
  const world = rootWorld(t);
  // Shown, so the row's state is visible rather than hidden.
  world.writeSettings({ ui: { showFinishedAgents: true } });
  world.writeDefinition("poet", {});
  world.script = (child) => child.reply(HAIKU);
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "poet", task: "haiku" }));
  await world.until(() => owner.pi.messageTexts().some((m) => m.includes(HAIKU)));
  world.clock.advance(5000); // past the widget throttle and a status scan
  await world.settle();
  const text = renderWidget(owner);
  assert.doesNotMatch(text, /◌|×/, text);
  assert.match(text, /○ poet/, text);
});
