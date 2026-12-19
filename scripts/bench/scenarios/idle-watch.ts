// Idle owner watching a store of a few hundred mailboxes in many scopes while foreign-scope children
// write their state, as ChildRuntime heartbeats do. Unit of work: one foreign state write. Catches a
// write that wakes every watcher (a chmod of the mailbox directory on each write, issue 142): each
// wake-up costs a full store scan. A tree that discovers by the change journal alone (#320) opens no
// store watch, so it reports n/a here: journal-sparse-watch measures its discovery.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { importFrom, journalOnly } from "../load-tree.ts";

const OWNER = "bench-owner";
const FOREIGN_SCOPES = 40;
const MAILBOXES_PER_SCOPE = 7; // 280 foreign mailboxes, plus the owner's 5
const WRITERS = 12; // distinct foreign mailboxes that heartbeat
const ROUNDS = 2; // measured writes = WRITERS * ROUNDS
const SETTLE_MS = 150; // time for inotify events and the watcher's zero-delay coalescing to drain
// The fallback poll is pushed out of the window so only fs events cause wake-ups: counts then do
// not depend on how long the window took.
const FALLBACK_POLL_MS = 3_600_000;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export default {
  name: "idle-watch",
  unit: "foreign state write",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const { tree, counters, tmpDir } = ctx;
    // ctx.smoke: a tiny population and window, enough to run every step once.
    const foreignScopes = ctx.smoke ? 2 : FOREIGN_SCOPES;
    const writerCount = ctx.smoke ? 2 : WRITERS;
    const rounds = ctx.smoke ? 1 : ROUNDS;
    const settleMs = ctx.smoke ? 20 : SETTLE_MS;
    const imp = (p: string) => importFrom(tree, `packages/pelegate/src/${p}`);
    let mods: any;
    try {
      const [store, kinds, schema, clock, status, messaging, ownerSide, fakeHc] = await Promise.all(
        [
          imp("store/mailbox.ts"),
          imp("kinds/registry.ts"),
          imp("settings/schema.ts"),
          imp("adapters/node-clock.ts"),
          imp("services/status-tracker.ts"),
          imp("services/messaging.ts"),
          imp("runtime/owner-side.ts"),
          importFrom(tree, "packages/pelegate/test/support/fake-hc.ts"),
        ],
      );
      mods = { store, kinds, schema, clock, status, messaging, ownerSide, fakeHc };
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    if (journalOnly(tree, mods.schema))
      return {
        skipped:
          "this tree discovers by the change journal alone (#320) and opens no store watch; journal-sparse-watch measures its discovery",
      };
    const { FileMailboxStore } = mods.store;
    const settings = {
      ...mods.schema.DEFAULTS,
      mailbox: { ...mods.schema.DEFAULTS.mailbox, watchFallbackPollMs: FALLBACK_POLL_MS },
    };
    const clock = mods.clock.createNodeClock();
    const makeStore = () =>
      new FileMailboxStore({
        mailboxRoot: join(tmpDir, "mailboxes"),
        peersRoot: join(tmpDir, "peers"),
        locksDir: join(tmpDir, "locks"),
        kinds: mods.kinds.KINDS,
        settings: () => settings,
        clock,
      });

    // Population, built through the store API like a real session would.
    const setupStore = makeStore();
    const T0 = Date.now();
    let counter = 0;
    // append and markProcessed return promises (since the async sequence lock); each is awaited so
    // the whole population is on disk before the measured window opens.
    const make = async (scopeId: string, owner: string, label: string, working: boolean) => {
      const runId = uuid(100000 + counter);
      const requestId = uuid(200000 + counter);
      counter++;
      const mailbox = setupStore.locate(scopeId, label);
      const base = { version: 1, runId, ownerSessionId: owner, scopeId, label };
      const state = {
        ...base,
        piSessionId: `pi-${label}-${counter}`,
        definition: "scout",
        cwd: "/work",
        depth: 1,
        updatedAt: T0,
      };
      await setupStore.append(mailbox, "request", {
        ...base,
        id: requestId,
        createdAt: T0,
        kind: "request",
        text: `bench task ${label}`,
      });
      if (working) {
        setupStore.writeState(mailbox, {
          ...state,
          lifecycle: "running",
          activeRequestId: requestId,
          lastActivityAt: T0,
        });
        await setupStore.markProcessed(mailbox, "child", requestId);
      } else {
        const resultId = uuid(300000 + counter);
        setupStore.writeState(mailbox, {
          ...state,
          lifecycle: "settled",
          completedRequestId: requestId,
        });
        await setupStore.append(mailbox, "result", {
          ...base,
          id: resultId,
          createdAt: T0 + 1,
          kind: "result",
          requestId,
          piSessionId: state.piSessionId,
          outcome: "completed",
          text: `done ${label}`,
          completedAt: T0 + 1,
        });
        await setupStore.markProcessed(mailbox, "owner", resultId);
      }
      // What this mailbox must hold on disk once the population is built (checked before the window).
      const processed = working
        ? { side: "child", id: requestId }
        : { side: "owner", id: uuid(300000 + counter) };
      return { mailbox, runId, requestId, scopeId, owner, label, state, working, processed };
    };
    const own = [
      await make(OWNER, OWNER, "own-done-1", false),
      await make(OWNER, OWNER, "own-done-2", false),
      await make(OWNER, OWNER, "own-done-3", false),
      await make(OWNER, OWNER, "own-hb", true),
      await make(OWNER, OWNER, "own-msg", true),
    ];
    const foreign: Awaited<ReturnType<typeof make>>[] = [];
    for (let s = 0; s < foreignScopes; s++) {
      const scopeId = `scope-${String(s).padStart(3, "0")}`;
      for (let j = 0; j < MAILBOXES_PER_SCOPE; j++)
        foreign.push(await make(scopeId, `${scopeId}-owner`, `w${j}`, j === 0));
    }
    const writers = foreign.filter((f) => f.label === "w0").slice(0, writerCount);

    // A missing setup write would leave the population incomplete (or land inside the measured window)
    // and skew it silently, so check the
    // whole population is on disk first: the request, the state and the processed marker of every
    // mailbox, and the result of every settled one. A missing write fails here; a dropped
    // await on an uncontended write does not, because those finish synchronously.
    for (const m of [...own, ...foreign]) {
      const where = `${m.scopeId}/${m.label}`;
      const problems = [
        setupStore.read(m.mailbox, "request", m.requestId) ? "" : "request record",
        setupStore.readState(m.mailbox) ? "" : "state",
        setupStore.isProcessed(m.mailbox, m.processed.side, m.processed.id)
          ? ""
          : "processed marker",
        m.working || setupStore.read(m.mailbox, "result", m.processed.id) ? "" : "result record",
      ].filter(Boolean);
      if (problems.length > 0)
        throw new Error(
          `idle-watch: setup is not on disk before the measured window (${where} lacks its ${problems.join(", ")}); a setup write is missing, so the window would measure an incomplete population or its late writes. Action: make sure every store write in make() is awaited and completes.`,
        );
    }

    // The owner session, wired like the owner root (default settings but the poll).
    let ids = 0;
    const common = {
      clock,
      ids: { uuid: () => uuid(++ids + 900000) },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      trace: { emit() {} },
      settings,
      identity: {
        role: "owner",
        sessionId: OWNER,
        scopeId: OWNER,
        cwd: "/work",
        agentDir: join(tmpDir, "agent"),
        dataRoot: tmpDir,
        depth: 0,
      },
      pelegateVersion: "bench",
    };
    const notifier = { deliver: (_n: unknown, done?: () => void) => done?.(), alert() {} };
    const stores = mods.ownerSide.buildStores({
      dataRoot: tmpDir,
      agentDir: common.identity.agentDir,
      scopeId: OWNER,
      settings: () => settings,
      clock,
      ids: common.ids,
      logger: common.logger,
    });
    const hc = new mods.fakeHc.FakeHc({ coreId: "bench-core" });
    for (const c of [own[3]!, own[4]!]) {
      await hc.run({
        argv: ["pi"],
        cwd: "/work",
        env: {},
        outlive_parent: true,
        no_notify: true,
        labels: {
          "pelegate.run": c.runId,
          "pelegate.owner": c.owner,
          "pelegate.scope": c.scopeId,
          "pelegate.label": c.label,
        },
      });
    }
    const status = new mods.status.StatusTrackerService({
      ...common,
      hc,
      store: stores.store,
      notifier,
      sessions: {
        locate: async () => undefined,
        read: async () => {
          throw new Error("no sessions in the bench");
        },
      },
    });
    const messaging = new mods.messaging.MessagingServiceImpl({
      ...common,
      store: stores.store,
      evidence: stores.evidence,
      hc,
      notifier,
      claimDelivery: mods.ownerSide.deliveryClaimer(join(tmpDir, "locks")),
    });
    const ac = new AbortController();
    await status.start(ac.signal);
    await messaging.start(ac.signal);

    // A foreign child process: its own store instance, the ChildRuntime pulse (read, read, write).
    const writer = makeStore();
    counters.wrapMethod(FileMailboxStore.prototype, "scan", "scans");
    counters.wrapMethod(FileMailboxStore.prototype, "writeState", "stateWrites");
    const pulse = (h: (typeof writers)[number]): void => {
      writer.readState(h.mailbox);
      const s = writer.readState(h.mailbox);
      const now = Date.now();
      writer.writeState(h.mailbox, { ...s, lastActivityAt: now, updatedAt: now });
    };
    for (const h of writers) pulse(h); // warm-up: first write per mailbox may verify or fix its mode
    await sleep(settleMs * 2);
    counters.reset();
    for (let r = 0; r < rounds; r++) {
      for (const h of writers) {
        pulse(h);
        await sleep(settleMs);
      }
    }
    const measured = counters.snapshot();
    ac.abort();
    await Promise.allSettled([messaging.stop(), status.stop()]);
    return { units: writers.length * rounds, counters: measured };
  },
};
