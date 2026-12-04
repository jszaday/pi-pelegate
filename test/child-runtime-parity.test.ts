// Contract-drift checks between the child runtime (services/, which may not import store/) and the
// store constants it repeats. Lives under test/, the layer that may import both sides.

import assert from "node:assert/strict";
import test from "node:test";
import { CONTEXT_RETIRED_ENTRY } from "../src/services/child-runtime.ts";
import { canonicalResultRef } from "../src/services/child-text.ts";
import { canonicalResultRef as storeCanonicalResultRef } from "../src/store/result-refs.ts";
import { CONTEXT_RETIRED_ENTRY as readerEntry } from "../src/store/session-reader.ts";

test("child runtime repeats the store's canonical result ref format", () => {
  for (const [scope, label, seq] of [
    ["scope-1", "worker", 1],
    ["owner-session", "a-b_c", 42],
  ] as const)
    assert.equal(canonicalResultRef(scope, label, seq), storeCanonicalResultRef(scope, label, seq));
});

test("child runtime writes the retirement entry the session reader looks for", () => {
  assert.equal(CONTEXT_RETIRED_ENTRY, readerEntry);
});
