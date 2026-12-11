// Helpers for the second crash batch (resume, rollback, orphan reclaim, core restart): cut the
// doomed owner off at a named hc call, build a second owner's recovery service, and read the
// mailbox the way a restarted owner sees it. Builds on `CrashableOwner`; does not change it.

import type { HcBackend } from "../../../src/ports/hc.ts";
import { RecoveryService } from "../../../src/services/recovery.ts";
import { ownerIdentity } from "../../support/service-harness.ts";
import type { LifecycleWorld } from "../../support/lifecycle-world.ts";
import type { CrashableOwner } from "./crash-owner.ts";

const NEVER = (): Promise<never> => new Promise<never>(() => undefined);

type Method = "list" | "kill" | "rm";

/**
 * Makes `doomed` die around the next hc call of `method` whose params satisfy `when`. With
 * `after: false` the process dies before the call reaches hc (the call never answers); with
 * `after: true` hc performs it and the reply is lost. Returns a function that restores hc; call it
 * before the fresh owner starts. The doomed owner reads `world.w.hc` methods at call time, so
 * patching the shared fake affects only calls still to come.
 */
export function crashAt(
  world: LifecycleWorld,
  doomed: CrashableOwner,
  method: Method,
  options: { after: boolean; when?: (args: unknown[]) => boolean },
): () => void {
  const hc = world.w.hc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = hc[method]!;
  let fired = false;
  hc[method] = async function patched(this: unknown, ...args: unknown[]) {
    if (fired || doomed.dead || (options.when && !options.when(args)))
      return original.apply(this, args);
    fired = true;
    if (!options.after) {
      doomed.crash();
      return NEVER();
    }
    await original.apply(this, args);
    doomed.crash();
    return NEVER();
  };
  return () => {
    hc[method] = original;
  };
}

/** True when an hc list call is the one rollback and orphan GC make, filtered by one run label. */
export const byRunLabel = (args: unknown[]): boolean => {
  const labels = (args[0] as { labels?: Record<string, string> } | undefined)?.labels;
  return labels?.["pelegate.run"] !== undefined;
};

/** A recovery service for a different owner session (its own identity and terminal). */
export function otherOwnerRecovery(
  world: LifecycleWorld,
  sessionId = "other-owner-session",
  terminalId = "t-other",
): RecoveryService {
  const w = world.w;
  return new RecoveryService({
    ...w.deps,
    identity: ownerIdentity({ agentDir: w.dir, terminalId, sessionId }),
    hc: w.hc as HcBackend,
    store: w.store,
    evidence: w.evidence,
    sessions: world.sessions,
    notifier: w.notifier,
  });
}

/** Mailbox entries of the session, as the store sees them. */
export function mailboxes(world: LifecycleWorld) {
  return world.w.store.scan(world.w.identity.scopeId).entries;
}

export function entryOf(world: LifecycleWorld, label: string) {
  return mailboxes(world).find((e) => e.state.label === label);
}

export function recordsOf(world: LifecycleWorld, label: string, kind: "request" | "result") {
  const entry = entryOf(world, label)!;
  return world.w.store.list(entry.mailbox, [kind]);
}
