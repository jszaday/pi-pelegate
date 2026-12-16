// Receiver cost of delivering a burst of peer messages while the owner streams (receipts held back,
// then released), with a backlog of already processed messages. It exists to catch a change that
// relists the inbox per receipt or re-reads the processed-ids file per record: the cost then grows
// with the backlog and the counters show it long before a wall clock does.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { importFrom } from "../load-tree.ts";

/** Retained processed messages, and new messages in the burst. Sized to stay fast, not to be realistic. */
export const RETAINED = 200;
export const BURST = 20;

const ALICE = "aaaaaaaa-0000-4000-8000-000000000001";
const BOB = "bbbbbbbb-0000-4000-8000-000000000002";
const SUPPORT = "packages/pelegate/test/support";

export interface PreparedBurst {
  /** Delivers the burst: one poll, then every held receipt. Synchronous, so a CPU clock can bracket it. */
  step(): void;
  /** Messages the receiver delivered since the backlog was seeded. */
  delivered(): number;
  cleanup(): Promise<void>;
}

/** The world, seeded and ready to deliver; `{ skipped }` when the tree lacks a module the harness needs. */
export async function prepareBurst(
  tree: string,
  counters?: Counters,
  sizes = { retained: RETAINED, burst: BURST },
): Promise<PreparedBurst | { skipped: string }> {
  const { retained, burst } = sizes;
  let mods: any[];
  try {
    mods = await Promise.all([
      importFrom(tree, `${SUPPORT}/service-harness.ts`),
      importFrom(tree, `${SUPPORT}/store-fixtures.ts`),
      importFrom(tree, "packages/pelegate/src/store/mailbox.ts"),
      importFrom(tree, "packages/pelegate/src/store/peer-gc.ts"),
      importFrom(tree, "packages/pelegate/src/kinds/registry.ts"),
      importFrom(tree, "packages/pelegate/src/services/peers.ts"),
    ]);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      return { skipped: `peer-burst needs modules this tree lacks: ${(error as Error).message}` };
    }
    throw error;
  }
  const [harness, fixtures, mailbox, peerGc, registry, peers] = mods;
  if (!harness.serviceWorld || !peers.PeerServiceImpl || !peerGc.FilePeerInboxCollector) {
    return { skipped: "peer-burst needs serviceWorld, PeerServiceImpl and FilePeerInboxCollector" };
  }
  if (counters) {
    const proto = mailbox.FileMailboxStore.prototype;
    counters.wrapMethod(proto, "list", "storeList");
    counters.wrapMethod(proto, "isProcessed", "isProcessedCalls");
    counters.wrapMethod(proto, "processedIds", "processedIdsCalls");
    counters.wrapMethod(proto, "markProcessed", "markProcessedCalls");
  }
  const settings = fixtures.settingsWith();
  const world = harness.serviceWorld({ settings, startTime: Date.now() });
  const stores = { mailboxRoot: join(world.dir, "mailboxes"), peersRoot: join(world.dir, "peers") };
  const store = new mailbox.FileMailboxStore({
    ...stores,
    locksDir: join(world.dir, "locks"),
    kinds: registry.KINDS,
    settings: () => settings,
    clock: world.clock,
    logger: world.logger,
  });
  const collector = new peerGc.FilePeerInboxCollector({
    peersRoot: stores.peersRoot,
    dataRoot: world.dir,
    store,
    settings: () => settings,
  });
  const session = async (id: string, name: string) => {
    const term = await world.hc.run({
      argv: ["pi"],
      cwd: `/work/${name}`,
      env: {},
      labels: {},
      outlive_parent: false,
      no_notify: true,
    });
    const identity = harness.ownerIdentity({
      sessionId: id,
      scopeId: id,
      cwd: `/work/${name}`,
      agentDir: world.dir,
      role: "owner",
      terminalId: term.address,
    });
    const notifier = new harness.RecordingNotifier();
    const svc = new peers.PeerServiceImpl({
      ...world.deps,
      settings,
      identity,
      hc: world.hc,
      store,
      notifier,
      collector,
      sessionName: () => name,
    });
    return { svc, notifier };
  };
  const alice = await session(ALICE, "alice");
  const bob = await session(BOB, "bob");
  const stop = async () => {
    await bob.svc.stop();
    await alice.svc.stop();
    world.cleanup();
  };
  try {
    await bob.svc.start();
    const poll = () => pollOnce(world, settings);
    const send = async (text: string) => {
      const out = await alice.svc.message({ peer: BOB, message: text });
      if (!out.ok) throw new Error(`peer-burst seed failed: ${out.error.message}`);
    };
    for (let i = 0; i < retained; i++) await send(`old ${i}`);
    poll();
    if (bob.notifier.delivered.length !== retained) {
      throw new Error(
        `peer-burst seeded ${retained} messages but ${bob.notifier.delivered.length} were delivered`,
      );
    }
    for (let i = 0; i < burst; i++) await send(`new ${i}`);
    bob.notifier.holdReceipts = true;
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    step() {
      pollOnce(world, settings);
      while (bob.notifier.heldReceipts.length) bob.notifier.heldReceipts.shift()!();
    },
    delivered: () => bob.notifier.delivered.length - retained,
    cleanup: stop,
  };
}

function pollOnce(world: any, settings: any): void {
  world.clock.advance(settings.mailbox.watchFallbackPollMs);
}

export default {
  name: "peer-burst",
  unit: "delivered message",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const sizes = ctx.smoke ? { retained: 5, burst: 3 } : { retained: RETAINED, burst: BURST };
    const prepared = await prepareBurst(ctx.tree, ctx.counters, sizes);
    if ("skipped" in prepared) return prepared;
    try {
      ctx.counters.reset();
      prepared.step();
      const counters = ctx.counters.snapshot();
      if (prepared.delivered() !== sizes.burst) {
        throw new Error(`peer-burst delivered ${prepared.delivered()} of ${sizes.burst} messages`);
      }
      return { units: sizes.burst, counters };
    } finally {
      await prepared.cleanup();
    }
  },
};
