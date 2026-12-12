// Facts about child harnesses that the stop path needs and that do not depend on any I/O. The
// harness a child runs on is recorded in its state at launch (`AgentState.harness`), so a later
// change to, or loss of, its definition file cannot change how it is stopped.

/**
 * Harnesses whose running turn cannot be interrupted through hc: `terminal.interrupt` sends a key
 * the harness ignores (FreeHand's driver gets `esc` in its pty input), so the stop sequence skips
 * it, and the grace period that follows, and goes straight to the driver's SIGTERM shutdown, which
 * interrupts the harness itself. An unlisted or absent harness (pi, Claude Code, a state written
 * before the field existed) is stopped the established way.
 */
const MAILBOX_INTERRUPT_HARNESSES: ReadonlySet<string> = new Set(["freehand"]);

export function interruptsThroughMailbox(harness: string | undefined): boolean {
  return harness !== undefined && MAILBOX_INTERRUPT_HARNESSES.has(harness);
}
