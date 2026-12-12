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
import type { OwnerWakeRecord } from "../adapters/claude-owner-notifier.ts";

export const EXIT_OK = 0;
export const EXIT_TOOL_ERROR = 1; // pelegate-protocol: documented CLI exit code (`tool`: the tool reported an error)
export const EXIT_SERVICE = 2; // pelegate-protocol: documented CLI exit code
export const EXIT_TIMEOUT = 3; // pelegate-protocol: documented CLI exit code
/** `hook rewake` exit 2 means "a message was delivered, wake Claude" (Claude Code's asyncRewake contract). */
export const EXIT_REWAKE = 2; // pelegate-protocol: Claude Code asyncRewake hook exit code
export const EXIT_USAGE = 64; // pelegate-protocol: documented CLI exit code (EX_USAGE)

/** How often `hook rewake` in owner mode reads the owner wake queue. */
export const OWNER_WAKE_POLL_MS = 250; // pelegate-protocol: wake latency bound, not a setting

/** The owner wake queue, as `hook rewake` reads it (a FileQueue satisfies this). */
export interface OwnerWakeSource {
  list(): { name: string; value: OwnerWakeRecord }[];
  remove(name: string): void;
}

export interface RunDeps {
  peers: PeerService;
  notifier: FirstNoticeNotifier;
  clock: Clock;
  who: WhoamiInfo;
  out(text: string): void;
  err(text: string): void;
  /** Where `hook rewake` writes the delivered text; `err` when absent. */
  deliver?(text: string): void;
  /** Serves the MCP protocol on stdio until stdin ends; the composition root owns the streams. */
  serveMcp(): Promise<void>;
  /**
   * Claims the single-instance guard for this session's rewake watch. Returns its release, or
   * undefined when another watch holds it.
   */
  claimRewakeGuard(): (() => void) | undefined;
  /**
   * Present for a Claude Code owner: `hook rewake` also waits on this queue, and the first of the
   * peer inbox and the queue to hold something is printed and ends the wait.
   */
  ownerWake?: OwnerWakeSource;
  /**
   * Claims the single-reader guard for the wake queue, which several sessions' hooks can share
   * (the queue is keyed by terminal, so after `/clear` the old and new session both reach it).
   * Returns its release, or undefined when another hook reads it; this watch then skips the queue
   * but still serves the peer inbox. Absent: the queue is read unguarded.
   */
  claimWakeGuard?(): (() => void) | undefined;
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
    case "tool":
      // Needs no session, hc or peers, so the composition root runs it before building any of them.
      throw new Error("pelegate tool is dispatched by the composition root (cli/main.ts)");
    case "freehand":
      // The launcher runs from main.ts before any peer service exists; this is not reachable there.
      deps.err("freehand: internal error: the launcher is started by the composition root.");
      return EXIT_USAGE;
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
  | { kind: "wake" }
  | { kind: "timeout" }
  | { kind: "unavailable"; outcome: Outcome<PeerListing> };

/**
 * Prints the queued owner notices once one of them wants a wake, then removes them, and returns
 * true. The text is printed before any entry is removed, so a failure in between repeats a notice
 * (at-least-once) instead of losing one. Notices that do not wake (`wake: false`) ride along with
 * the first waking one and otherwise stay queued. Returns false when stopped first: the abort, or
 * the peer notice having been printed (the queue is then left untouched for the next watch).
 */
async function printWakeQueue(
  source: OwnerWakeSource,
  deps: RunDeps,
  peerPrinted: () => boolean,
  signal: AbortSignal,
): Promise<boolean> {
  for (;;) {
    if (signal.aborted || peerPrinted()) return false;
    const entries = source.list();
    if (entries.some((entry) => entry.value.wake)) {
      (deps.deliver ?? deps.err)(entries.map((entry) => entry.value.text).join("\n\n"));
      for (const { name } of entries) {
        try {
          source.remove(name);
        } catch (error) {
          deps.err(
            `pelegate hook: could not remove the delivered notice ${name}: ${error instanceof Error ? error.message : String(error)} Action: none needed unless it appears again; then ignore the repeat.`,
          );
        }
      }
      return true;
    }
    await deps.clock.sleep(OWNER_WAKE_POLL_MS, signal).catch(() => undefined);
  }
}

/**
 * Labels this terminal as a peer and waits for the first message or the timeout, then unlabels.
 * With `wake` (a Claude Code owner) the owner wake queue is waited on as well; the queue works even
 * when the peer service is unavailable, in which case the peer problem is reported only if nothing
 * else arrives.
 */
async function waitForNotice(
  timeoutMs: number,
  deps: RunDeps,
  announce: boolean,
  write: (notice: OwnerNotice) => void,
  wake?: OwnerWakeSource,
): Promise<Waited> {
  const { peers, notifier, clock, who } = deps;
  const timer: { handle?: TimerHandle } = {};
  const timedOut = new Promise<false>((resolve) => {
    timer.handle = clock.setTimeout(() => resolve(false), timeoutMs);
  });
  const stopWake = new AbortController();
  const woken: Promise<"wake"> = wake
    ? printWakeQueue(wake, deps, () => notifier.delivered !== undefined, stopWake.signal).then(
        (printed) => (printed ? "wake" : new Promise<never>(() => undefined)),
      )
    : new Promise<never>(() => undefined);
  woken.catch(() => undefined); // a failure surfaces through the race below, or is moot after it
  let down: Outcome<PeerListing> | undefined;
  try {
    notifier.arm(write);
    await peers.start();
    // `start` swallows an unavailable service (no hc, peers disabled); a probe tells us why.
    const probe = await peers.list();
    if (!probe.ok) {
      if (wake === undefined) return { kind: "unavailable", outcome: probe };
      down = probe;
    } else if (announce)
      deps.err(
        `watching as ${JSON.stringify(who.name)} (peer id ${who.peerId}) on terminal ${who.terminalId}`,
      );
    const got = await Promise.race([notifier.first, timedOut, woken]);
    if (got === "wake") return { kind: "wake" };
    const notice = got === false ? notifier.delivered : got;
    if (notice !== undefined) return { kind: "notice", notice };
    return down === undefined ? { kind: "timeout" } : { kind: "unavailable", outcome: down };
  } finally {
    timer.handle?.cancel();
    stopWake.abort();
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
    case "wake": // only `hook rewake` waits on the wake queue
      return EXIT_OK; // already printed by the notifier, before the message was marked processed
  }
}

/** The wake queue this watch may read, with the release of its guard (a no-op when none is held). */
function claimWakeQueue(deps: RunDeps): { source?: OwnerWakeSource; release(): void } {
  if (deps.ownerWake === undefined) return { release() {} };
  if (deps.claimWakeGuard === undefined) return { source: deps.ownerWake, release() {} };
  const release = deps.claimWakeGuard();
  return release === undefined ? { release() {} } : { source: deps.ownerWake, release };
}

/**
 * One armed wait for a Claude Code asyncRewake hook. Exit 2 with the envelope on stderr wakes
 * Claude; every other path exits 0, and only an unavailable runtime says why (the operator has
 * something to fix), so exit 2 never occurs without a message. Idle paths are silent.
 */
async function rewake(timeoutMs: number, deps: RunDeps): Promise<number> {
  const release = deps.claimRewakeGuard();
  if (release === undefined) return EXIT_OK; // another watch is armed for this session
  const wake = claimWakeQueue(deps);
  try {
    const waited = await waitForNotice(
      timeoutMs,
      deps,
      false,
      (notice) => (deps.deliver ?? deps.err)(notice.content),
      wake.source,
    );
    switch (waited.kind) {
      case "unavailable":
        if (!waited.outcome.ok)
          deps.err(`pelegate hook: ${errorText(waited.outcome.error).replaceAll("\n", " ")}`);
        return EXIT_OK;
      case "timeout":
        return EXIT_OK;
      case "notice":
      case "wake":
        return EXIT_REWAKE; // the text is already on stderr (printed before the processed mark)
    }
  } finally {
    wake.release();
    release();
  }
}
