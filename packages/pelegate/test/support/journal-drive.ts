// A service world whose discovery runs as in a session (docs/design-mailbox-journal.md sections 5.4,
// 5.6 and 13): the world's store announces every durable write to its `AnnouncingFollower`
// (test/support/announcing-follower.ts), and the world's real reconcile scheduler is started on the
// world's clock, so a change no notice names is found by the reconcile scan, the backstop. A service
// built in it takes `journal: w.journal`.

import type { ServiceWorld, ServiceWorldOptions } from "./service-harness.ts";
import { serviceWorld } from "./service-harness.ts";

type Hooks = { after(fn: () => unknown): void };

/**
 * A service world with its reconcile scheduler started. With `selfPoll` the follower is also
 * polled every `mailbox.watchFallbackPollMs`, as the owner watcher polls it in production, for a
 * service that only subscribes (the status tracker).
 */
export function drivenWorld(
  t: Hooks,
  options: ServiceWorldOptions & { selfPoll?: boolean } = {},
): ServiceWorld {
  const { selfPoll, ...worldOptions } = options;
  const w = serviceWorld(worldOptions);
  t.after(w.cleanup);
  const { follower, reconcile } = w.journal;
  void reconcile.start();
  w.clock.advance(0); // the start scan, skipped with no subscriber yet: one interval timer is left
  t.after(() => reconcile.stop());
  if (selfPoll) {
    follower.poll(); // the baseline, as the owner watcher's start polls first
    const poll = w.clock.setInterval(() => follower.poll(), w.settings.mailbox.watchFallbackPollMs);
    t.after(() => poll.cancel());
  }
  return w;
}
