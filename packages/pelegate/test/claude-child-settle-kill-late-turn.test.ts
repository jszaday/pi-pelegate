// A late turn and the MCP server SIGKILLed before writing its message: it is still reported once (#453). Each case
// starts two server processes, so each kill point has a claude-child-settle-kill-late-turn*.test.ts
// file of its own, to stay far from the limit on a test file.

import { lateTurnKilled } from "./support/claude-child-settle-durability.ts";

lateTurnKilled("before-message");
