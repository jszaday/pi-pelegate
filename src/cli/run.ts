// Runs one parsed command against injected services and returns an exit code. All I/O goes
// through `out`/`err`, so the whole flow is testable with fakes.

import type { Clock, TimerHandle } from "../ports/runtime.ts";
import type { PeerService } from "../ports/services.ts";
import type { Command, OutputMode } from "./args.ts";
import {
  peersText,
  receiptText,
  renderNotice,
  renderOutcome,
  renderWhoami,
  type Rendered,
  type WhoamiInfo,
} from "./format.ts";
import type { FirstNoticeNotifier } from "./notifier.ts";

export const EXIT_OK = 0;
export const EXIT_SERVICE = 2; // pelegate-protocol: documented CLI exit code
export const EXIT_TIMEOUT = 3; // pelegate-protocol: documented CLI exit code
export const EXIT_USAGE = 64; // pelegate-protocol: documented CLI exit code (EX_USAGE)

export interface RunDeps {
  peers: PeerService;
  notifier: FirstNoticeNotifier;
  clock: Clock;
  who: WhoamiInfo;
  out(text: string): void;
  err(text: string): void;
  /** Serves the MCP protocol on stdio until stdin ends; the composition root owns the streams. */
  serveMcp(): Promise<void>;
}

function emit(deps: RunDeps, r: Rendered): void {
  if (r.stdout !== undefined) deps.out(r.stdout);
  if (r.stderr !== undefined) deps.err(r.stderr);
}

export async function runCommand(
  command: Command,
  mode: OutputMode,
  deps: RunDeps,
): Promise<number> {
  switch (command.name) {
    case "whoami":
      emit(deps, renderWhoami(deps.who, mode));
      return EXIT_OK;
    case "peers": {
      const outcome = await deps.peers.list();
      emit(deps, renderOutcome(outcome, mode, peersText));
      return outcome.ok ? EXIT_OK : EXIT_SERVICE;
    }
    case "message": {
      const outcome = await deps.peers.message({ peer: command.peer, message: command.text });
      emit(deps, renderOutcome(outcome, mode, receiptText));
      return outcome.ok ? EXIT_OK : EXIT_SERVICE;
    }
    case "mcp":
      await deps.serveMcp();
      return EXIT_OK;
    case "watch":
      return watch(command.timeoutMs, mode, deps);
  }
}

async function watch(timeoutMs: number, mode: OutputMode, deps: RunDeps): Promise<number> {
  const { peers, notifier, clock, who } = deps;
  const timer: { handle?: TimerHandle } = {};
  const timedOut = new Promise<false>((resolve) => {
    timer.handle = clock.setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    await peers.start();
    // `start` swallows an unavailable service (no hc, peers disabled); a probe tells us why.
    const probe = await peers.list();
    if (!probe.ok) {
      emit(deps, renderOutcome(probe, mode, peersText));
      return EXIT_SERVICE;
    }
    deps.err(
      `watching as ${JSON.stringify(who.name)} (peer id ${who.peerId}) on terminal ${who.terminalId}`,
    );
    const got = await Promise.race([notifier.first, timedOut]);
    if (got === false) {
      deps.err(
        `watch: no message within ${timeoutMs} ms. Action: run \`pelegate watch\` again, or raise --timeout-ms.`,
      );
      return EXIT_TIMEOUT;
    }
    emit(deps, renderNotice(got, mode));
    return EXIT_OK;
  } finally {
    timer.handle?.cancel();
    await peers.stop();
  }
}
