import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { FakePiHost } from "../test/support/fake-pi.ts";
import { rootWorld } from "../test/support/root-world.ts";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { CapturingLogger, CapturingTrace } from "@jszaday/pelegate/testing/service-harness";
import { install, productionDeps } from "./index.ts";

test("test-env removes herdr-core variables", () => {
  for (const name of ["HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HC_SESSION"]) {
    assert.equal(process.env[name], undefined, name);
  }
});

test("test-env points PI_CODING_AGENT_DIR at a fresh temp dir", () => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  assert.ok(dir && dir.startsWith(tmpdir()));
  assert.ok(existsSync(dir));
});

test("the factory registers only session handlers; nothing starts before session_start", (t) => {
  const world = rootWorld(t);
  const pi = new FakePiHost({ sessionId: "s", cwd: world.workDir });
  const pending = world.clock.pending;
  assert.equal(install(pi, world.deps({}, [], new CapturingLogger(), [])), "owner");
  const events = [...pi.handlers.keys()];
  assert.ok(events.includes("session_start") && events.includes("session_shutdown"));
  // The rest are the notifier's context captures (it is attached here; see NotifierSlot).
  assert.ok(events.includes("ui_prompt_start"), events.join(", "));
  assert.equal(pi.tools.size, 0);
  assert.equal(pi.commands.size, 0);
  assert.equal(world.clock.pending, pending, "no timer started");
});

test("any PELEGATE_* variable selects the child root", (t) => {
  const world = rootWorld(t);
  const pi = new FakePiHost({ sessionId: "s", cwd: world.workDir });
  const deps = world.deps({ PELEGATE_LABEL: "x" }, [], new CapturingLogger(), []);
  deps.childSession = () => ({}) as never;
  assert.equal(install(pi, deps), "child");
});

test("a child with an unusable contract stays a plain pi session and says why", async (t) => {
  const world = rootWorld(t);
  const pi = new FakePiHost({ sessionId: "s", cwd: world.workDir });
  const deps = world.deps({ PELEGATE_CHILD: "1" }, [], new CapturingLogger(), []);
  deps.childSession = () => ({ dispose: () => undefined }) as never;
  install(pi, deps);
  await pi.start();
  assert.equal(pi.tools.size, 0, "no tools for an unverified child");
  const errors = pi.notifications.filter((n) => n.level === "error").map((n) => n.text);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /PELEGATE_MAILBOX is not set/);
  assert.match(errors[0]!, /Start this agent with delegate_agent/);
  await pi.shutdown();
});

test("production deps resolve the package version, extension path and bundled agents", () => {
  const deps = productionDeps();
  assert.match(deps.pelegateVersion, /^\d+\.\d+\.\d+/);
  assert.ok(deps.extensionPath.endsWith("/src/index.ts") && existsSync(deps.extensionPath));
  assert.ok(existsSync(deps.bundledAgentsDir));
  assert.equal(deps.agentDir(), process.env.PI_CODING_AGENT_DIR);
});

test("the production hc client reports to the sink it is given, and works without one", async () => {
  const deps = productionDeps();
  const trace = new CapturingTrace();
  const input = {
    // Nothing listens here: the call fails, and is an operation all the same.
    endpoint: { socketPath: process.env.HC_SOCKET!, source: "HC_SOCKET" as const },
    settings: DEFAULTS,
    logger: new CapturingLogger(),
  };
  for (const sink of [{ trace }, {}]) {
    const hc = deps.hcClient({ ...input, ...sink });
    await assert.rejects(hc.hello());
    await hc.close();
  }
  assert.equal(trace.of("hc.hello").length, 1);
});

test("problems found while the session starts reach the user as alerts", async (t) => {
  const world = rootWorld(t);
  world.writeSettings({ ui: { statusWidgetMaxRows: "many" } });
  const pi = new FakePiHost({ sessionId: "s", cwd: world.workDir });
  const env = { HC_SOCKET: `/tmp/${"x".repeat(200)}.sock` };
  install(pi, world.deps(env, [], new CapturingLogger(), []));
  await pi.start();
  const texts = pi.notifications.map((n) => `${n.level}: ${n.text}`);
  assert.ok(
    texts.some((x) => x.startsWith("warning: pelegate settings problems")),
    texts.join("\n"),
  );
  assert.ok(
    texts.some((x) => /cannot reach herdr-core: .*Unix socket path on \w+ holds at most/.test(x)),
    texts.join("\n"),
  );
  const out = await pi.callTool("list_agents", {});
  assert.ok(out.text.length > 0, "tools still answer, with the hc failure as their error");
  await pi.shutdown();
});
