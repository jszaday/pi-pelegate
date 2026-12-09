// The faux model extension for the pi-bg smoke scenario: the same provider as faux-ext.ts with the
// script in script-bg.ts. The task's log path comes from PI_SMOKE_BG_LOG.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SMOKE_BG } from "./config.ts";
import { registerFaux } from "./faux-core.ts";
import { decideBg } from "./script-bg.ts";

export default function smokeBgFaux(pi: ExtensionAPI): void {
  const logFile = process.env[SMOKE_BG.logEnv] ?? "";
  registerFaux(pi, (depth, _runId, messages) => decideBg(depth, messages, logFile));
}
