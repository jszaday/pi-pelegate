// A real owner session, built for a bench by the tree's own composition code, unchanged:
// `buildStores` and `OwnerSide` from runtime/owner-side.ts over the shipped settings, with the
// process journal from store/journal-notifier.ts where the tree has one (#255), as the pi and
// Claude Code owner roots build it. Shared by sparse-history-world.ts (a large tree, few changes)
// and delivery-world.ts (delegation and result delivery); each adds its own agents, clock and hc.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { importFrom } from "./load-tree.ts";

export const SRC = "packages/pelegate/src";
export const SUPPORT = "packages/pelegate/test/support";
export const OWNER = "bench-owner";
const VERSION = "bench";
const NO_SPAN = { add() {}, sent() {}, answered() {}, end() {} };
/** Records nothing. `emit` is what a tree from before the trace spans calls instead of `start`. */
const NO_TRACE = { start: () => NO_SPAN, emit() {} };
const HOST = { ok: true as const, hostId: "bench-host", hostname: "bench" };

/** The modules every owner bench needs, by the name of this map's key; a world adds its own. */
const OWNER_MODULES = {
  ownerSide: `${SRC}/runtime/owner-side.ts`,
  schema: `${SRC}/settings/schema.ts`,
  kinds: `${SRC}/kinds/registry.ts`,
  nodeClock: `${SRC}/adapters/node-clock.ts`,
  fakeHc: `${SUPPORT}/fake-hc.ts`,
  fakeIds: `${SUPPORT}/fake-ids.ts`,
};

/**
 * Imports the owner's modules and `extra` from `tree`, plus `journal` (undefined on a tree from
 * before the change journal); `{ skipped }` when the tree lacks one of the others.
 */
export async function loadOwnerModules(
  tree: string,
  extra: Record<string, string> = {},
): Promise<any> {
  let m: any;
  try {
    m = Object.fromEntries(
      await Promise.all(
        Object.entries({ ...OWNER_MODULES, ...extra }).map(async ([k, rel]) => [
          k,
          await importFrom(tree, rel),
        ]),
      ),
    );
  } catch (error) {
    return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
  }
  // Outside the try: a journal that is there but does not load fails the run, or the tree would be
  // measured as one from before the journal.
  const journal = `${SRC}/store/journal-notifier.ts`;
  if (existsSync(join(tree, journal))) m.journal = await importFrom(tree, journal);
  return m;
}

export interface OwnerParts {
  dataRoot: string;
  agentDir: string;
  /** The owner's stores, announcing through `journal`. */
  stores: any;
  /** The owner's process journal; undefined on a tree without one. */
  journal: any;
  /** Clock, ids, logger, trace, settings, identity and version, as every service takes them. */
  common: any;
  /** Warnings and errors logged, and (added by a world's notifier) alerts raised. */
  problems: string[];
  /** The journal of another process on this host: a series of its own. Undefined like `journal`. */
  processJournal(sessionId: string, clock: any, schedule?: (fn: () => void) => void): any;
  /** Another process's store on the same data root; without `journal` it announces nothing. */
  processStore(clock: any, journal?: any): any;
  /** The owner side over these parts; not started. */
  side(host: {
    hc: any;
    notifier: any;
    catalog?: any;
    deps?: any;
    ownerModel?: () => string | undefined;
  }): any;
}

/** Builds the owner's stores and journal under `tmpDir`. `m` is from `loadOwnerModules`. */
export function ownerParts(m: any, o: { tmpDir: string; settings: any; clock: any }): OwnerParts {
  const { settings, clock } = o;
  const dataRoot = join(o.tmpDir, "data");
  const agentDir = join(o.tmpDir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const problems: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn(message: string) {
      problems.push(`warn: ${message}`);
    },
    error(message: string) {
      problems.push(`error: ${message}`);
    },
  };
  const processJournal: OwnerParts["processJournal"] = (sessionId, at, schedule) =>
    m.journal?.createProcessJournal({
      dataRoot,
      settings: () => settings,
      clock: at,
      logger,
      host: () => HOST,
      runId: () => crypto.randomUUID(),
      pid: process.pid,
      sessionId,
      version: VERSION,
      ...(schedule ? { schedule } : {}),
    });
  const ids = new m.fakeIds.FakeIds();
  const common = {
    clock,
    ids,
    logger,
    trace: NO_TRACE,
    settings,
    identity: {
      role: "owner",
      sessionId: OWNER,
      scopeId: OWNER,
      cwd: "/work",
      agentDir,
      dataRoot,
      depth: 0,
    },
    pelegateVersion: VERSION,
  };
  const journal = processJournal(OWNER, clock);
  const stores = m.ownerSide.buildStores({
    dataRoot,
    agentDir,
    scopeId: OWNER,
    settings: () => settings,
    clock,
    ids,
    logger,
    ...(journal ? { journal } : {}),
  });
  return {
    dataRoot,
    agentDir,
    stores,
    journal,
    common,
    problems,
    processJournal,
    processStore: (at, announceTo) =>
      new (stores.store.constructor as any)({
        mailboxRoot: join(dataRoot, "mailboxes"),
        peersRoot: join(dataRoot, "peers"),
        locksDir: join(dataRoot, "locks"),
        kinds: m.kinds.KINDS,
        settings: () => settings,
        clock: at,
        ...(announceTo ? { notices: announceTo.notices } : {}),
      }),
    side: (host) =>
      new m.ownerSide.OwnerSide({
        common,
        stores,
        catalog: {},
        deps: { host: {}, env: {}, claudeMainPath: "/nonexistent" },
        ownerModel: () => undefined,
        trustsProject: () => true,
        retention: false,
        ...host,
      }),
  };
}

/** Throws when a run logged an error or raised an alert that `allowed` does not match. */
export function assertHealthy(
  scenario: string,
  problems: readonly string[],
  allowed?: RegExp,
): void {
  const bad = problems.filter(
    (l) => /^(alert|error):/.test(l) && !(allowed?.test(l) === true && l.startsWith("alert:")),
  );
  if (bad.length > 0)
    throw new Error(
      `${scenario}: the owner raised ${bad.length} alerts or errors, so the run did not measure a healthy owner: ${bad.slice(0, 3).join(" | ")}`,
    );
}
