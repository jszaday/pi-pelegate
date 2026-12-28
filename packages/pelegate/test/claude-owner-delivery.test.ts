// A Claude Code owner's hook killed (SIGKILL) before any of a queued notice reaches stderr must
// leave it for the next one (#452). The world is test/support/owner-delivery.ts. Each case starts
// real hook processes, so peer messages and the drain are in claude-owner-delivery-messages.test.ts
// and claude-owner-delivery-drain.test.ts, to keep each file far from the limit on a test file.

import { killedBeforeWrite } from "./support/owner-delivery.ts";

killedBeforeWrite("notice");
