import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import type { MailboxChange } from "../ports/store.ts";
import { asLeaf } from "../definitions/agent-definitions.ts";
import { claudeLaunchArgs } from "../definitions/claude-launch-args.ts";
import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { TOOLS } from "../tools/registry.ts";
import { OWNER_SESSION_ID } from "../../test/support/service-harness.ts";
import { agentState, result, uuid } from "../../test/support/store-fixtures.ts";
import { randomUUID } from "node:crypto";
import { createProcessJournal } from "../store/journal-notifier.ts";
import { FileOwnerPresence } from "../store/owner-presence.ts";
import {
  buildStores,
  hasOpenDelegations,
  OwnerSide,
  PEER_TOOL_NAMES,
  requiredToolsFor,
  type OwnerSideInput,
} from "./owner-side.ts";

/** The process journal a composition root builds, over the world's data root. */
function processJournal(t: { after(fn: () => unknown): void }, w: ServiceWorld) {
  const journal = createProcessJournal({
    dataRoot: w.dir,
    settings: () => w.settings,
    clock: w.clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
  });
  t.after(() => journal.close());
  return journal;
}

// The composition root hands the recovery service the mailbox store as its lease, so the store-wide
// cleanup of every session of one data root runs under the store's lease (#204).
test("owner side: the retention pass runs its store-wide cleanup under the data root's lease", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const intervals: number[] = [];
  const real = w.store.runExclusiveSweep.bind(w.store);
  w.store.runExclusiveSweep = (interval, sweep) => {
    intervals.push(interval);
    return real(interval, sweep);
  };
  const side = new OwnerSide({
    trustsProject: () => true,
    common: w.deps,
    hc: w.hc,
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: {} as never,
      journal: processJournal(t, w),
    },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: false,
  } satisfies OwnerSideInput);
  await side.recovery.collectGarbage();
  assert.deepEqual(intervals, [w.settings.mailbox.gcIntervalMs]);
  assert.equal(
    existsSync(join(w.dir, "locks", "retention-sweep.json")),
    true,
    "the stamp lands in the data root's locks directory",
  );
  // The same data root, a second session: the lease it finds is the first one's, so it skips.
  await side.recovery.collectGarbage();
  assert.equal(intervals.length, 2);
  assert.ok(w.logger.at("info").some((l) => /store-wide cleanup skipped/.test(l.message)));
});

// #254: the process's notifier is built once by the composition root and shared by every store it
// builds.
test("buildStores hands the process journal's notifier to the mailbox store it builds", (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const journal = processJournal(t, w);
  const changes: MailboxChange[] = [];
  t.mock.method(journal.notices, "announce", (c: MailboxChange) => void changes.push(c));
  const stores = buildStores({
    dataRoot: w.dir,
    agentDir: w.dir,
    scopeId: "scope-session",
    settings: () => w.settings,
    clock: w.clock,
    ids: w.ids,
    logger: w.logger,
    journal,
  });
  assert.equal(stores.journal, journal);
  stores.store.writeState(stores.store.locate("scope-session", "a"), agentState({ label: "a" }));
  assert.deepEqual(
    changes.map((c) => c.kind),
    ["state"],
  );
});

// #256: the composition root hands the retention lifecycle the process journal, so the journal's
// dead-series removal runs with every retention pass.
test("owner side: the retention lifecycle runs the process journal's sweep", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  let sweeps = 0;
  const journal = processJournal(t, w);
  const spied = {
    ...journal,
    sweep: (signal?: AbortSignal) => {
      sweeps += 1;
      return journal.sweep(signal);
    },
  };
  const side = new OwnerSide({
    trustsProject: () => true,
    common: w.deps,
    hc: w.hc,
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: {} as never,
      journal: spied,
    },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: true,
  } satisfies OwnerSideInput);
  const retention = side.retention!;
  t.after(() => retention.stop());
  await retention.start();
  await w.clock.advanceAsync(0);
  // The store's sweep runs first on real files, which the fake clock cannot flush.
  await retention.whenIdle();
  assert.equal(sweeps, 1);
});

// #26: the composition root wires the owner records, or no owner outside hc is ever proven gone.
test("owner side: it claims its session on recovery and releases it when the services stop", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const side = new OwnerSide({
    trustsProject: () => true,
    common: w.deps,
    hc: w.hc,
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: {} as never,
      journal: processJournal(t, w),
    },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: false,
  } satisfies OwnerSideInput);
  const another = new FileOwnerPresence({
    root: join(w.dir, "owners"),
    hostId: () => "host-a",
  });
  await side.recovery.recover();
  assert.equal(another.judge(w.identity.sessionId), "alive");
  await side.stopServices();
  assert.equal(another.judge(w.identity.sessionId), "dead");
});

test("open delegations: a working child and an unread result are open, a read one is not", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const { scopeId } = w.identity;
  const box = w.store.locate(scopeId, "worker");
  w.store.claim(box)();
  const state = agentState({ ownerSessionId: OWNER_SESSION_ID, scopeId });
  const open = () => hasOpenDelegations({ store: w.store }, w.identity);
  assert.equal(open(), false, "no children");

  w.store.writeState(box, { ...state, lifecycle: "running", activeRequestId: uuid(1) });
  assert.equal(open(), true, "working child");
  w.store.writeState(box, { ...state, lifecycle: "settled" });
  assert.equal(open(), false, "settled child without a result");

  await w.store.append(box, "result", { ...result(2, uuid(1)), scopeId });
  assert.equal(open(), true, "unread result");
  await w.store.markProcessed(box, "owner", uuid(2));
  assert.equal(open(), false, "read result");
});

const DENY_DELEGATE = "mcp__pelegate__delegate_agent";
const OWNER_TOOLS = TOOLS.map((tool) => tool.name).filter((name) => !PEER_TOOL_NAMES.has(name));

const claudeDefinition = (frontmatter: DefinitionFrontmatter): AgentDefinition => ({
  name: "c",
  path: "/c.md",
  origin: "global",
  frontmatter: { name: "c", harness: "claude", ...frontmatter },
  body: "Be brief.",
});

/** The arguments a launch builds, with the required tools the composition roots pass. */
function claudeLaunch(definition: AgentDefinition) {
  const requiredTools = requiredToolsFor(DEFAULTS, definition);
  const argv = claudeLaunchArgs(definition, { requiredTools });
  const value = (flag: string) =>
    argv.includes(flag) ? argv[argv.indexOf(flag) + 1]!.split(",") : [];
  return {
    owner: OWNER_TOOLS.filter((name) => requiredTools.includes(name)),
    tools: value("--tools"),
    denied: value("--disallowedTools"),
  };
}

test("claude delegation: a closed tool list keeps the owner tools only with agents", () => {
  for (const tools of [["read"], ["read", "delegate_agent"]]) {
    const delegating = claudeLaunch(claudeDefinition({ tools, agents: ["scout"] }));
    assert.deepEqual(delegating.owner, OWNER_TOOLS);
    assert.deepEqual(delegating.tools, ["Read"]);
    assert.equal(
      delegating.denied.some((name) => name.startsWith("mcp__pelegate")),
      false,
    );
  }
  assert.deepEqual(claudeLaunch(claudeDefinition({ tools: ["read"] })).owner, []);
  assert.throws(
    () => claudeLaunch(claudeDefinition({ tools: ["delegate_agent"] })),
    /field tools: .*may not delegate/,
  );
});

test("claude delegation: a definition with agents that takes delegation away is denied it", () => {
  const taken: DefinitionFrontmatter[] = [
    { noTools: true },
    { tools: [] },
    { excludeTools: ["delegate_agent"] },
    { tools: ["-delegate_agent"] },
    { tools: ["read", "-delegate_agent"] },
  ];
  for (const frontmatter of taken) {
    const launched = claudeLaunch(claudeDefinition({ ...frontmatter, agents: ["scout"] }));
    const label = JSON.stringify(frontmatter);
    assert.deepEqual(launched.owner, [], label);
    assert.ok(launched.denied.includes(DENY_DELEGATE), label);
  }
});

test("claude delegation: at the depth limit the agent is a leaf with no owner tools", () => {
  const leaf = claudeLaunch(
    asLeaf(claudeDefinition({ tools: ["read", "delegate_agent"], agents: ["scout"] })),
  );
  assert.deepEqual(leaf.owner, []);
  assert.deepEqual(leaf.tools, ["Read"]);
  assert.equal(leaf.denied.includes(DENY_DELEGATE), false);
});
