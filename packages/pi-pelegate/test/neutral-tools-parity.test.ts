// The shared tool names of `harness: any` against the installed pi: a new pi tool fails here until
// someone decides whether both harnesses share it.
import assert from "node:assert/strict";
import test from "node:test";
import { NOT_SHARED_TOOLS, SHARED_TOOLS } from "@jszaday/pelegate/definitions/neutral-definitions";
import { allToolNames } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js";

/** Not shared, and not in pi's list of built-ins: pi registers them in other places. */
const OUTSIDE_THE_LIST = [
  "codemode",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

test("every pi tool is shared or refused with a reason", () => {
  const undecided = [...allToolNames].filter(
    (name) => !SHARED_TOOLS.has(name) && !NOT_SHARED_TOOLS.has(name),
  );
  assert.deepEqual(undecided, [], "decide in definitions/neutral-definitions.ts");
  const pi: ReadonlySet<string> = allToolNames;
  for (const name of [...SHARED_TOOLS.keys(), ...NOT_SHARED_TOOLS.keys()])
    if (!OUTSIDE_THE_LIST.includes(name)) assert.ok(pi.has(name), `pi has no ${name}`);
});
