// Runs one parsed command against injected services and returns an exit code. All I/O goes
// through `out`/`err`, so the whole flow is testable with fakes.

import type { Clock, Notifier, OwnerNotice, TimerHandle } from "../ports/runtime.ts";
import type { Outcome, PeerListing, PeerService } from "../ports/services.ts";
import type { OutputMode, RuntimeCommand } from "./args.ts";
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
import type { OwnerSession, OwnerWakeRecord } from "../adapters/claude-owner-notifier.ts";
import type { FileQueue } from "../adapters/claude-queue.ts";

export const EXIT_OK = 0;
export const EXIT_SERVICE = 2; // pelegate-protocol: documented CLI exit code
export const EXIT_TIMEOUT = 3; // pelegate-protocol: documented CLI exit code
/** `hook rewake` exit 2 means "a message was delivered, wake Claude" (Claude Code's asyncRewake contract). */
export const EXIT_REWAKE = 2; // pelegate-protocol: Claude Code asyncRewake hook exit code
export const EXIT_USAGE = 64; // pelegate-protocol: documented CLI exit code (EX_USAGE)

/** How often `hook rewake` in owner mode reads the queues. */
export const OWNER_WAKE_POLL_MS = 250; // pelegate-protocol: wake latency bound, not a setting

/**
 * The Notifier of an owner's `hook rewake`. It takes each peer message over for the session's peer
 * queue and holds its receipt: the message is marked processed only once its text is through, by the
 * receipt when this watch sees that, else by a later watch.
 */
export class HandoffNotifier implements Notifier {
  readonly #alert: Notifier["alert"];
  readonly #held = new Map<string, () => void>();
  #take?: (id: string, text: string) => void;

  constructor(alert: Notifier["alert"]) {
    this.#alert = alert;
  }

  /** Sets where a message goes; must be called before the peer service starts. */
  arm(take: (id: string, text: string) => void): void {
    this.#take = take;
  }

  deliver(notice: OwnerNotice, onDelivered?: () => void): void {
    const id = notice.details?.recordId;
    if (typeof id !== "string" || this.#take === undefined)
      throw new Error(
        "pelegate cannot queue this peer message. Action: report this as a bug; it stays in the inbox.",
      );
    this.#take(id, notice.content); // a throw leaves it undelivered, so the service retries it
    if (onDelivered !== undefined) this.#held.set(id, onDelivered);
  }

  /** Gives the receipt held for `id`, once; nothing when this watch did not take that message. */
  receipt(id: string): void {
    const held = this.#held.get(id);
    this.#held.delete(id);
    held?.();
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    this.#alert(text, level);
  }
}

/** A Claude Code owner's side of `hook rewake`. */
export interface OwnerDelivery {
  session: OwnerSession;
  /** The wake queue of this terminal (or session). */
  wake: FileQueue<OwnerWakeRecord>;
  /** Keeps the whole of a text that a delivery cuts, and says how to read it (`keepWholeText`). */
  keep(text: string): string;
  /** The notifier the peer service was built with. */
  notifier: HandoffNotifier;
  /** Saves the processed mark of a peer message in this session's inbox. */
  markPeer(id: string): Promise<void>;
  /** The hook runs inside an hc terminal: the session's hooks are tracked only there. */
  inTerminal: boolean;
  /** The registration that started this watch also has `hook prompt` and `hook stop`. */
  turnHooks?: boolean;
  /** The longest the watch goes without reading queues whose directories did not change. */
  backstopMs?: number;
  /** SessionStart's `source`; absent for Stop. */
  source?: string;
}

export interface RunDeps {
  peers: PeerService;
  notifier: FirstNoticeNotifier;
  clock: Clock;
  who: WhoamiInfo;
  out(text: string): void;
  err(text: string): void;
  /**
   * Where `hook rewake` writes the delivered text; `err` when absent. `noticed`: it leads with its
   * notice line. `written` runs once the text is out.
   */
  deliver?(text: string, noticed: boolean, written: () => void): void;
  /** Serves the MCP protocol on stdio until stdin ends; the composition root owns the streams. */
  serveMcp(): Promise<void>;
  /**
   * Claims the single-instance guard for this session's rewake watch. Returns its release, or
   * undefined when another watch holds it.
   */
  claimRewakeGuard(): (() => void) | undefined;
  /** Present for `hook rewake` of a Claude Code owner; without it that command does nothing. */
  owner?: OwnerDelivery;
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
  command: RuntimeCommand,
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
    deps.err(
      `watching as ${JSON.stringify(who.name)} (peer id ${who.peerId}) on terminal ${who.terminalId}`,
    );
    const got = await Promise.race([notifier.first, timedOut]);
    const notice = got === false ? notifier.delivered : got;
    return notice === undefined ? { kind: "timeout" } : { kind: "notice", notice };
  } finally {
    timer.handle?.cancel();
    await stopPeers(deps);
  }
}

/** A message may already be out; a failed cleanup must not turn that delivery into an error. */
async function stopPeers(deps: RunDeps): Promise<void> {
  await deps.peers
    .stop()
    .catch((error: unknown) =>
      deps.err(
        `pelegate: could not stop the peer service cleanly: ${error instanceof Error ? error.message : String(error)} Action: none needed; the next run relabels this terminal.`,
      ),
    );
}

async function watch(timeoutMs: number, mode: OutputMode, deps: RunDeps): Promise<number> {
  const waited = await waitForNotice(timeoutMs, deps, (notice) =>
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

/** Saves the processed marks still owed for peer messages that are through. */
async function markDelivered(owner: OwnerDelivery, err: RunDeps["err"]): Promise<void> {
  for (const id of owner.session.delivered()) {
    try {
      await owner.markPeer(id);
      owner.session.marked(id, owner.wake);
    } catch (error) {
      err(
        `pelegate hook: could not save the processed mark of peer message ${id}: ${error instanceof Error ? error.message : String(error)} Action: check that the data root is writable; it is tried again at the next wake.`,
      );
    }
  }
}

/**
 * One armed wait for a Claude Code asyncRewake hook. Exit 2 with the text on stderr wakes Claude;
 * every other path exits 0, and only an unavailable runtime says why (the operator has something to
 * fix), so exit 2 never occurs without a message. Idle paths are silent.
 *
 * Peer messages and owner notices leave as a delegated child's texts do (child-hook.ts): claimed, in
 * flight under a delivery id, printed, and deleted only when `hook prompt` shows that they entered
 * the conversation. A session whose settings register no such hooks deletes them once written.
 */
async function rewake(timeoutMs: number, deps: RunDeps): Promise<number> {
  const { owner, clock, peers } = deps;
  if (owner === undefined) return EXIT_OK;
  const { session, notifier } = owner;
  if (owner.inTerminal)
    session.begin(owner.wake.directory, owner.source, clock.now(), owner.turnHooks);
  const release = deps.claimRewakeGuard();
  if (release === undefined) return EXIT_OK; // another watch is armed for this session
  const releaseWake = deps.claimWakeGuard ? deps.claimWakeGuard() : () => {};
  const wake = releaseWake === undefined ? undefined : owner.wake;
  try {
    // Before the service lists the inbox, so that what is through is not queued again.
    await markDelivered(owner, deps.err);
    notifier.arm((id, text) => {
      if (!session.holds(id)) session.peer.append({ text, mode: "prompt", at: clock.now(), id });
    });
    await peers.start();
    const probe = await peers.list();
    if (!probe.ok && wake === undefined) {
      deps.err(`pelegate hook: ${errorText(probe.error).replaceAll("\n", " ")}`);
      return EXIT_OK;
    }
    // Loaded here: every command loads this module, and only a watch needs the delivery rules.
    const { waitForInjection, DELIVERY_MAX_CHARS } = await import("./child-hook.ts");
    let delivery = "";
    const outcome = await waitForInjection({
      // One delivery is bounded, since Claude Code shortens a longer hook text (#480).
      source: session.bounded(session.peer, DELIVERY_MAX_CHARS, owner.keep),
      ...(wake === undefined
        ? {}
        : { reports: session.bounded(wake, DELIVERY_MAX_CHARS, owner.keep) }),
      ...(wake === undefined ? {} : { backlog: session.backlog(wake) }),
      deliveryId: () => (delivery = session.newDeliveryId()),
      ...(wake === undefined ? {} : { due: session.watchGate(wake, clock, owner.backstopMs) }),
      recover: () => {
        session.recover(clock.now(), wake);
        for (const id of session.delivered()) notifier.receipt(id);
      },
      clock,
      timeoutMs,
      pollMs: OWNER_WAKE_POLL_MS,
      err: deps.err,
      print: (text) => {
        const id = delivery;
        const written = () => {
          if (!session.confirms()) session.confirm((other) => other === id, wake);
        };
        if (deps.deliver) return deps.deliver(text, true, written);
        deps.err(text);
        written();
      },
    });
    if (outcome === "delivered") return EXIT_REWAKE;
    // The wake queue works without the peer service, so its problem is told only if nothing came.
    if (!probe.ok) deps.err(`pelegate hook: ${errorText(probe.error).replaceAll("\n", " ")}`);
    return EXIT_OK;
  } finally {
    await stopPeers(deps);
    releaseWake?.();
    release();
  }
}
