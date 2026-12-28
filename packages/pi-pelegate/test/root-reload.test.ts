// /reload safety of both composition roots (amendments F4, R1): session_shutdown stops everything
// a session started (timers, mailbox watchers' polls, hc subscriptions and connections, pi
// handlers, the widget, the peer labels and inbox watch), the per-runtime guard is released, and
// the next session_start (same runtime or a reloaded one) registers the tools again. A start or a
// shutdown that fails part way still releases everything it holds.

import assert from "node:assert/strict";
import test from "node:test";
import { DOUBLE_LOAD_MESSAGE, NotifierSlot, openSession } from "../src/runtime/owner-root.ts";
import { Delegation } from "@jszaday/pelegate/services/delegation";
import { MessagingServiceImpl } from "@jszaday/pelegate/services/messaging";
import { PeerServiceImpl } from "@jszaday/pelegate/services/peers";
import { RetentionLifecycle } from "@jszaday/pelegate/services/retention";
import { StatusTrackerService } from "@jszaday/pelegate/services/status-tracker";
import { install } from "../src/index.ts";
import { hasLaunchMarker, PI_LAUNCH_MARKER } from "@jszaday/pelegate/core/launch-args";
import { FakePiHost } from "./support/fake-pi.ts";
import { CapturingLogger, ScriptedChildSession } from "@jszaday/pelegate/testing/service-harness";
import type { ChildSessionHandle } from "../src/runtime/child-root.ts";
import { HcView, rootWorld, type RootProcess, type RootWorld } from "./support/root-world.ts";

/**
 * Handlers left once a session is gone: session_start and session_shutdown, plus the owner's
 * turn_start and model_select context captures and its agent_start and agent_end header redraws.
 * A child adds one agent_start check for tool names another source took over (#155). Scripted
 * child sessions register none.
 */
const FACTORY_HANDLERS = { owner: 6, child: 3 } as const;

function assertStopped(world: RootWorld, proc: RootProcess, what: string): void {
  assert.ok(proc.views.length > 0, `${what}: an hc connection was opened`);
  for (const view of proc.views) {
    assert.equal(view.closed, true, `${what}: hc connection closed`);
    assert.equal(view.openSubscriptions, 0, `${what}: no hc subscription left`);
  }
  assert.equal(
    proc.pi.handlerCount(),
    FACTORY_HANDLERS[proc.role],
    `${what}: only the factory handlers stay`,
  );
  assert.equal(proc.pi.widgets.size, 0, `${what}: widget removed`);
  assert.equal(proc.session?.disposed ?? true, true, `${what}: child session disposed`);
}

test("owner root: two reloads leak nothing and register the tools again", async (t) => {
  const world = rootWorld(t);
  let owner = await world.startOwner();
  const tools = [...owner.pi.tools.keys()];
  assert.ok(tools.includes("delegate_agent"));
  assert.ok(owner.pi.widgets.has("pelegate"), "widget shown");
  assert.ok(owner.pi.commands.has("pelegate"));
  assert.ok(world.clock.pending > 0, "the session runs timers (a check that can fail)");
  const peerLabel = () => world.hc.peek(owner.terminal)?.labels["pelegate.peer"];
  assert.equal(peerLabel(), owner.sessionId, "peers labelled the owner's terminal");
  for (let round = 1; round <= 2; round++) {
    const old = owner;
    owner = await world.reload(old);
    assertStopped(world, old, `reload ${round}`);
    assert.deepEqual([...owner.pi.tools.keys()], tools, `reload ${round}: tools registered again`);
    assert.deepEqual(owner.pi.notifications, [], `reload ${round}: no double-load notice`);
    assert.equal(peerLabel(), owner.sessionId, `reload ${round}: peers started again`);
  }
  // A restart on the same runtime (no new factory call) re-registers too.
  const before = owner.pi.registrations.length;
  await owner.pi.shutdown();
  assertStopped(world, owner, "same-runtime restart");
  await owner.pi.start();
  await world.settle();
  assert.equal(owner.pi.registrations.length, before + tools.length);
  await owner.pi.shutdown();
  assert.equal(world.clock.pending, 0, "no timer or mailbox poll left running");
  await owner.pi.shutdown(); // idempotent
  assert.equal(peerLabel(), undefined, "peers removed their labels on shutdown");
});

test("child root: reloading a child mid-assignment leaks nothing and re-registers", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["poet"] });
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "hold" }),
  );
  assert.equal(out.isError, false, out.text);
  let child = world.child("relay");
  const tools = [...child.pi.tools.keys()];
  assert.ok(tools.includes("await_owner") && tools.includes("delegate_agent"), String(tools));
  for (let round = 1; round <= 2; round++) {
    const old = child;
    child = await world.reload(old);
    await world.until(() => child.pi.tools.size > 0);
    assertStopped(world, old, `child reload ${round}`);
    assert.deepEqual([...child.pi.tools.keys()], tools, `child reload ${round}: tools again`);
  }
  await world.shutdownAll();
  for (const p of world.processes) assertStopped(world, p, p.label ?? "owner");
  assert.equal(world.clock.pending, 0, "no timer or mailbox poll left running in any root");
  assert.deepEqual(world.failures, []);
});

test("child root #367: the factory adapter gets the launch marker from argv, a restarted one none", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", {});
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "hold" }),
  );
  assert.equal(out.isError, false, out.text);
  const child = world.child("relay");
  assert.ok(hasLaunchMarker(child.argv), "the owner launched the child with the marker");
  assert.equal(child.argv.join(" ").includes("hold"), false, "argv carries no request text");
  assert.deepEqual(child.sessionOptions, [{ launchMarker: PI_LAUNCH_MARKER }]);
  // A restart on the same runtime gets no initial message from pi, so its adapter has no marker.
  await child.pi.shutdown();
  await child.pi.start();
  await world.settle();
  assert.deepEqual(child.sessionOptions, [{ launchMarker: PI_LAUNCH_MARKER }, {}]);
  await world.shutdownAll();
  assert.deepEqual(world.failures, []);
});

test("child root #367: a second copy yields the launch marker to the active one", async (t) => {
  const world = rootWorld(t);
  const pi = new FakePiHost({ sessionId: "dup-child", cwd: world.workDir });
  const deps = world.deps(
    {
      PATH: "/usr/bin",
      PELEGATE_CHILD: "1",
      PELEGATE_MAILBOX: `${world.dir}/mailbox`,
      PELEGATE_RUN_ID: "00000000-0000-4000-8000-0000000000aa",
      PELEGATE_OWNER_SESSION_ID: "owner-session",
      PELEGATE_SCOPE: "owner-session",
      PELEGATE_LABEL: "dup",
      PELEGATE_DEPTH: "1",
      PELEGATE_DEFINITION: "relay",
      PELEGATE_ALLOWED_DEFINITIONS: "",
    },
    ["pi", "--", PI_LAUNCH_MARKER],
    new CapturingLogger(),
    [],
  );
  const disposals: unknown[][] = [];
  deps.childSession = () => {
    const session = new ScriptedChildSession("dup-child") as ScriptedChildSession &
      ChildSessionHandle;
    session.dispose = (...args: unknown[]) => void disposals.push(args);
    return session;
  };
  install(pi, deps);
  install(pi, deps);
  await pi.start();
  await world.settle();
  assert.deepEqual(disposals[0], [{ yieldLaunch: true }], "the inactive copy yields the marker");
  await pi.shutdown();
});

test("a second copy in the same runtime stays inactive and says so", async (t) => {
  const world = rootWorld(t);
  const pi = new FakePiHost({ sessionId: "dup", cwd: world.workDir });
  const deps = world.deps({ PATH: "/usr/bin" }, [], new CapturingLogger(), []);
  delete deps.logger; // the production (alerting) logger
  install(pi, deps);
  install(pi, deps);
  await pi.start();
  assert.ok(
    pi.handlerCount() > 2 * FACTORY_HANDLERS.owner,
    "the active copy's notifier is attached (a control)",
  );
  assert.equal(pi.registrations.filter((n) => n === "delegate_agent").length, 1);
  assert.deepEqual(
    pi.notifications.map((n) => n.text),
    [DOUBLE_LOAD_MESSAGE],
  );
  await pi.shutdown();
  assert.equal(
    pi.handlerCount(),
    2 * FACTORY_HANDLERS.owner,
    "only the two copies' factory handlers stay: the inactive copy's notifier was detached too",
  );
  assert.equal(world.clock.pending, 0);
});

test("a start that fails part way releases what it took, says why, and can start again", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", {});
  const broken = new Set<string>();
  world.beforeStart = (proc) => {
    if (!broken.has(proc.role)) return;
    (proc.pi.ctx.ui as { setWidget: unknown }).setWidget = () => {
      throw new Error("the TUI refused the widget");
    };
  };
  broken.add("owner");
  const owner = await world.startOwner();
  const failed = owner.pi.notifications.filter((n) => n.level === "error");
  assert.equal(failed.length, 1);
  assert.match(
    failed[0]!.text,
    /could not start in this session: the TUI refused the widget\..*\/reload/,
  );
  assertStopped(world, owner, "failed owner start");
  assert.equal(world.clock.pending, 0, "no timer left by the failed start");
  // The claim was released: a second start on the same runtime is not "loaded twice".
  (owner.pi.ctx.ui as { setWidget: unknown }).setWidget = () => undefined;
  await owner.pi.start();
  await world.settle();
  assert.ok(!owner.pi.notifications.some((n) => n.text.includes("loaded twice")));
  assert.ok(owner.views.at(-1)!.closed === false, "the second start runs");

  broken.add("child");
  world.script = () => undefined;
  void owner.pi.callTool("delegate_agent", { definition: "relay", task: "x" }).catch(() => {});
  await world.until(() => world.processes.some((p) => p.role === "child" && p.views.length > 0));
  await world.settle();
  const child = world.processes.find((p) => p.role === "child")!;
  assert.match(
    child.pi.notifications.find((n) => n.level === "error")?.text ?? "",
    /could not start in this session: the TUI refused the widget/,
  );
  assertStopped(world, child, "failed child start");
  await owner.pi.shutdown();
});

test("a failing shutdown step does not skip the later ones", async (t) => {
  const world = rootWorld(t);
  const owner = await world.startOwner();
  (owner.pi.ctx.ui as { setWidget: unknown }).setWidget = (_key: string, content: unknown) => {
    if (content === undefined) throw new Error("the TUI is gone");
  };
  await owner.pi.shutdown();
  assert.ok(
    owner.logger.at("error").some((l) => /shutdown: dispose the widget failed/.test(l.message)),
    "the failure is logged",
  );
  for (const view of owner.views) assert.equal(view.closed, true, "hc still closed");
  assert.equal(world.clock.pending, 0, "services and coalescer still stopped");
  (owner.pi.ctx.ui as { setWidget: unknown }).setWidget = () => undefined;
  await owner.pi.start();
  assert.ok(!owner.pi.notifications.some((n) => n.text.includes("loaded twice")), "released");
  await owner.pi.shutdown();
});

test("shutdown waits for a stuck background start at most runtime.shutdownTimeoutMs", async (t) => {
  const world = rootWorld(t);
  world.writeSettings({ runtime: { shutdownTimeoutMs: 2000 }, hc: { callTimeoutMs: 60000 } });
  const never = () => new Promise<never>(() => undefined);
  world.makeView = (hc) => {
    const view = new HcView(hc);
    view.hello = never;
    view.list = never;
    view.serverStatus = never;
    return view;
  };
  const owner = await world.startOwner();
  let done = false;
  const from = world.clock.now();
  const stopped = owner.pi.shutdown().then(() => (done = true));
  await world.until(() => done);
  await stopped;
  const waited = world.clock.now() - from;
  assert.ok(waited >= 2000 && waited < 60000, `waited ${waited} ms, bounded by the new setting`);
  const alert = owner.logger
    .at("error")
    .find((l) => /still running after runtime\.shutdownTimeoutMs \(2000 ms\)/.test(l.message));
  assert.ok(alert, "the expiry alert names the setting");
  assert.match(alert.message, /check that herdr-core is responsive or raise/, "and the action");
  assertStopped(world, owner, "stuck start");
});

test("the owner refreshes its pi context on turn and model events too (F3)", async (t) => {
  const world = rootWorld(t);
  const { pi } = await world.startOwner();
  const widget = pi.widgets.get("pelegate") as (
    tui: unknown,
    theme: unknown,
  ) => { render(width: number): string[] };
  // This terminal reports no status to hc, so the header's marker is the latest context's idleness.
  const header = () => widget({ requestRender() {} }, undefined).render(160)[0] ?? "";
  const context = (isIdle: () => boolean) => ({ ...pi.ctx, isIdle }) as typeof pi.ctx;
  assert.match(header(), /○/, "idle at the start");
  await pi.emit(
    "agent_start",
    {},
    context(() => {
      throw new Error("this extension context is stale");
    }),
  );
  assert.match(header(), /\?/, "a context pi has replaced reads as unknown and breaks no redraw");
  await pi.emit(
    "turn_start",
    {},
    context(() => false),
  );
  assert.match(header(), /●/, "turn_start brought a context that is busy");
  await pi.emit(
    "model_select",
    {},
    context(() => true),
  );
  assert.match(header(), /○/, "model_select brought one that is idle");
});

test("a service whose stop throws does not keep the others from stopping", async (t) => {
  const failing: [string, object, string, string][] = [
    ["peers.stop", PeerServiceImpl.prototype, "stop", "stop the peers"],
    ["delegation.dispose", Delegation.prototype, "dispose", "dispose the delegation"],
    ["retention.stop", RetentionLifecycle.prototype, "stop", "stop retention"],
  ];
  for (const [name, proto, method, step] of failing) {
    await t.test(name, async (sub) => {
      const world = rootWorld(sub);
      const owner = await world.startOwner();
      const messagingStop = sub.mock.method(MessagingServiceImpl.prototype, "stop");
      const statusStop = sub.mock.method(StatusTrackerService.prototype, "stop");
      // The service releases its own resources, then throws: only the OTHER services are at risk.
      const target = proto as Record<string, (...a: unknown[]) => unknown>;
      const real = target[method]!;
      sub.mock.method(target, method, function (this: unknown, ...a: unknown[]): unknown {
        const done = real.apply(this, a);
        const boom = () => {
          throw new Error(`${name} exploded`);
        };
        if (done instanceof Promise) return done.then(boom);
        return boom();
      });
      await owner.pi.shutdown();
      assert.equal(messagingStop.mock.callCount(), 1, "messaging.stop still ran");
      assert.equal(statusStop.mock.callCount(), 1, "status.stop still ran");
      assert.ok(
        owner.logger.at("error").some((l) => l.message.includes(`shutdown: ${step} failed`)),
      );
      for (const view of owner.views) {
        assert.equal(view.closed, true, "hc closed");
        assert.equal(view.openSubscriptions, 0, "no hc subscription left");
      }
      assert.equal(world.clock.pending, 0, "no timer or poll left");
    });
  }
});

test("a second session_start during a failed start's close waits instead of seeing a double load", async (t) => {
  const world = rootWorld(t);
  world.beforeStart = (proc) => {
    (proc.pi.ctx.ui as { setWidget: unknown }).setWidget = () => {
      throw new Error("the TUI refused the widget");
    };
  };
  const owner = await world.startOwner();
  const before = owner.pi.handlerCount();
  const first = owner.pi.start();
  const second = owner.pi.start();
  await Promise.all([first, second]);
  assert.ok(
    !owner.pi.notifications.some((n) => n.text.includes("loaded twice")),
    "no misleading double-load notice",
  );
  assert.equal(owner.pi.handlerCount(), before, "no notifier detached or left behind by the race");
});

test("openSession detaches the notifier it took when a later step throws", (t) => {
  const world = rootWorld(t);
  const pi = new FakePiHost({ sessionId: "os", cwd: world.workDir });
  const deps = world.deps({ PATH: "/usr/bin" }, [], new CapturingLogger(), []);
  Object.defineProperty(deps, "traceClock", {
    get() {
      throw new Error("trace clock unavailable");
    },
  });
  const baseline = pi.handlerCount();
  const slot = new NotifierSlot(pi, deps);
  assert.ok(pi.handlerCount() > baseline, "the slot's notifier attached handlers (a control)");
  assert.throws(() => openSession(slot, deps, pi.ctx, {}), /trace clock unavailable/);
  assert.equal(pi.handlerCount(), baseline, "the taken notifier was detached");
});
