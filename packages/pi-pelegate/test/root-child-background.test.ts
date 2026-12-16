// End to end through the child root's default wiring: pi-bg is answered on `pi.events`, the child
// root's runtime asks it at the turn boundary, and the result reaches the owner with the tasks.

import assert from "node:assert/strict";
import test from "node:test";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

const SNAPSHOT = {
  id: "bg3",
  command: "npm test",
  state: "background",
  startedAt: 1,
  description: "suite",
};

test("a child with a running pi-bg task is nudged once and its result names the task", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("worker", {});
  let nudge: string | undefined;
  let queries = 0;
  world.script = (child: RootProcess) => {
    // pi-bg as the frozen contract describes it: fills `reply` synchronously.
    child.pi.events.on("pi-bg:query", (q) => {
      queries += 1;
      (q as { reply?: unknown }).reply = { v: 1, running: [SNAPSHOT] };
    });
    nudge = child.session!.beforeSettle();
    assert.equal(child.session!.beforeSettle(), undefined, "nudged once");
    child.reply("started the suite");
  };
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "worker", task: "test it" }));
  await world.until(() => owner.pi.messageTexts().some((m) => m.includes("started the suite")));
  assert.match(nudge ?? "", /bg3: npm test \(suite\)/);
  assert.ok(queries >= 1);
  const notice = owner.pi.messageTexts().find((m) => m.includes("started the suite"))!;
  assert.match(notice, /not final\. 1 background task\(s\)/);
  assert.match(notice, /- bg3: npm test \(suite\)/);
  assert.ok(notice.indexOf("not final") < notice.indexOf("started the suite"));
});

test("negative control: no pi-bg answering means no nudge and an unmarked result", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("worker", {});
  let nudge: string | undefined = "unset";
  world.script = (child: RootProcess) => {
    nudge = child.session!.beforeSettle();
    child.reply("plain result");
  };
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "worker", task: "go" }));
  await world.until(() => owner.pi.messageTexts().some((m) => m.includes("plain result")));
  assert.equal(nudge, undefined);
  const notice = owner.pi.messageTexts().find((m) => m.includes("plain result"))!;
  assert.doesNotMatch(notice, /background task/);
});

test("a child warns once when another source takes one of its tool names over (#155)", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("worker", {});
  let child: RootProcess | undefined;
  world.script = (proc: RootProcess) => {
    child = proc;
    void proc.pi.emit("agent_start");
    proc.pi.toolSources.set("notify_owner", "npm:late-ext (/ext/late/index.ts)");
    void proc.pi.emit("agent_start");
    void proc.pi.emit("agent_start");
    proc.reply("done");
  };
  const owner = await world.startOwner();
  await world.drive(owner.pi.callTool("delegate_agent", { definition: "worker", task: "go" }));
  await world.until(() => owner.pi.messageTexts().some((m) => m.includes("done")));
  const notes = child!.pi.notifications.filter((n) => n.text.includes('"notify_owner"'));
  assert.equal(notes.length, 1, "reported once, and not before the takeover");
  assert.match(notes[0]!.text, /npm:late-ext/);
  assert.match(notes[0]!.text, /tools\.namePrefix/);
});
