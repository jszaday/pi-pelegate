// Helpers for the control-race tests: a lifecycle world with one launched child, small-grace stop
// settings, and hooks that run a callback at a chosen point inside an hc call.

import type { HcBackend } from "../../../src/ports/hc.ts";
import type { Settings } from "../../../src/settings/schema.ts";
import {
  expectOk,
  lifecycleWorld,
  type Child,
  type LifecycleWorld,
} from "../../support/lifecycle-world.ts";
import { settingsWith } from "../../support/store-fixtures.ts";

type Cleanup = Parameters<typeof lifecycleWorld>[0];

/** Stop does not wait out the real grace period; verification still has a bounded window. */
export const fastStop = (): Settings =>
  settingsWith({
    delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000 },
    mailbox: { noticeCoalesceMs: 0 },
  });

export interface Launched {
  world: LifecycleWorld;
  child: Child;
  terminal: string;
  sessionId: string;
}

/** An owner with one running, started child labelled `scout`. */
export async function launchedScout(t: Cleanup): Promise<Launched> {
  const world = lifecycleWorld(t, { settings: fastStop() });
  await world.startOwner();
  const out = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job one" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  return { world, child, terminal: out.terminalId, sessionId: out.sessionId };
}

/**
 * The child finishes its request and its terminal ends: a settled agent that resume accepts.
 * Close on result normally removes the terminal itself; one hc still lists is ended here.
 */
export async function settledScout(t: Cleanup): Promise<Launched> {
  const launched = await launchedScout(t);
  await launched.child.finish("first answer");
  await launched.world.flush();
  const left = (await launched.world.knownTerminals()).some((x) => x.address === launched.terminal);
  if (left) launched.world.w.hc.exit(launched.terminal);
  await launched.world.flush(6);
  return launched;
}

type Method = "kill" | "interrupt" | "rm" | "run";

/**
 * Runs `hook` once, inside the next call of `hc.<method>`, before the real call. The call waits for
 * whatever `hook` returns, so a test can start a competing operation at that exact point.
 */
export function beforeHc(hc: HcBackend, method: Method, hook: () => Promise<unknown>): void {
  const target = hc as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const real = target[method]!.bind(hc);
  let fired = false;
  target[method] = async (...args: unknown[]) => {
    if (!fired) {
      fired = true;
      await hook();
    }
    return real(...args);
  };
}
