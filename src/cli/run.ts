// Runs one parsed command against injected services and returns an exit code. All I/O goes
// through `out`/`err`, so the whole flow is testable with fakes.

import type { Clock, OwnerNotice, TimerHandle } from "../ports/runtime.ts";
import type { Outcome, PeerListing, PeerService } from "../ports/services.ts";
import type { Command, OutputMode } from "./args.ts";
import {
  errorText,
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
/** `hook rewake` exit 2 means "a message was delivered, wake Claude" (Claude Code's asyncRewake contract). */
export const EXIT_REWAKE = 2; // pelegate-protocol: Claude Code asyncRewake hook exit code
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
  /**
   * Claims the single-instance guard for this session's rewake watch. Returns its release, or
   * undefined when another watch holds it.
   */
  claimRewakeGuard(): (() => void) | undefined;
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
    case "hook":
      // `hook settings` prints a static file and `hook stop` only acts in a delegated child; the
      // composition root handles both.
      if (command.action !== "rewake") return EXIT_OK;
      return rewake(command.timeoutMs, deps);
  }
}

type Waited =
  | { kind: "notice"; notice: OwnerNotice }
  | { kind: "timeout" }
  | { kind: "unavailable"; outcome: Outcome<PeerListing> };

/** Labels this terminal as a peer and waits for the first message or the timeout, then unlabels. */
async function waitForNotice(
  timeoutMs: number,
  deps: RunDeps,
  announce: boolean,
  write: (notice: OwnerNotice) => void,
): Promise<Waited> {
  const { peers, notifier, clock, who } = deps;
  const timer: { handle?: TimerHandle } = {};
  const timedOut = new Promise<false>((resolve) => {
    timer.handle = clock.setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    notifier.arm(write);
    await peers.start();
    // `start` swallows an unavailable service (no hc, peers disabled); a probe tells us why.
    const probe = await peers.list();
    if (!probe.ok) return { kind: "unavailable", outcome: probe };
    if (announce)
      deps.err(
        `watching as ${JSON.stringify(who.name)} (peer id ${who.peerId}) on terminal ${who.terminalId}`,
      );
    const got = await Promise.race([notifier.first, timedOut]);
    const notice = got === false ? notifier.delivered : got;
    return notice === undefined ? { kind: "timeout" } : { kind: "notice", notice };
  } finally {
    timer.handle?.cancel();
    // A message may already be printed (and marked processed); a failed cleanup must not turn
    // that delivery into an error.
    await peers
      .stop()
      .catch((error: unknown) =>
        deps.err(
          `pelegate: could not stop the peer service cleanly: ${error instanceof Error ? error.message : String(error)} Action: none needed; the next run relabels this terminal.`,
        ),
      );
  }
}

async function watch(timeoutMs: number, mode: OutputMode, deps: RunDeps): Promise<number> {
  const waited = await waitForNotice(timeoutMs, deps, true, (notice) =>
    emit(deps, renderNotice(notice, mode)),
  );
  switch (waited.kind) {
    case "unavailable":
      emit(deps, renderOutcome(waited.outcome, mode, peersText));
      return EXIT_SERVICE;
    case "timeout":
      deps.err(
        `watch: no message within ${timeoutMs} ms. Action: run \`pelegate watch\` again, or raise --timeout-ms.`,
      );
      return EXIT_TIMEOUT;
    case "notice":
      return EXIT_OK; // already printed by the notifier, before the message was marked processed
  }
}

/**
 * One armed wait for a Claude Code asyncRewake hook. Exit 2 with the envelope on stderr wakes
 * Claude; every other path exits 0, and only an unavailable runtime says why (the operator has
 * something to fix), so exit 2 never occurs without a message. Idle paths are silent.
 */
async function rewake(timeoutMs: number, deps: RunDeps): Promise<number> {
  const release = deps.claimRewakeGuard();
  if (release === undefined) return EXIT_OK; // another watch is armed for this session
  try {
    const waited = await waitForNotice(timeoutMs, deps, false, (notice) =>
      deps.err(notice.content),
    );
    switch (waited.kind) {
      case "unavailable":
        if (!waited.outcome.ok)
          deps.err(`pelegate hook: ${errorText(waited.outcome.error).replaceAll("\n", " ")}`);
        return EXIT_OK;
      case "timeout":
        return EXIT_OK;
      case "notice":
        return EXIT_REWAKE; // the envelope is already on stderr (printed before the processed mark)
    }
  } finally {
    release();
  }
}
