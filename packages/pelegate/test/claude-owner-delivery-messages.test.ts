// A Claude Code owner's hook killed (SIGKILL) before any of a queued peer message reaches stderr
// must leave it for the next one, not marked processed (#452). The world is
// test/support/owner-delivery.ts; the owner's notices are in claude-owner-delivery.test.ts.

import { killedBeforeWrite } from "./support/owner-delivery.ts";

killedBeforeWrite("message");
