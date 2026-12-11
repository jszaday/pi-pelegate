// Contract-drift check between the child runtime (services/, which may not import store/) and the
// store constant it repeats. Lives under test/, the layer that may import both sides. The canonical
// result ref no longer needs one: the child runtime imports it from kinds/result-ref.ts.
// The retirement entry name stays here because it lives in the child runtime and the store's
// session reader, and kinds/ has no home for a session-entry name.

import assert from "node:assert/strict";
import test from "node:test";
import { CONTEXT_RETIRED_ENTRY } from "../src/services/child-runtime.ts";
import { CONTEXT_RETIRED_ENTRY as readerEntry } from "../src/store/session-reader.ts";

test("child runtime writes the retirement entry the session reader looks for", () => {
  assert.equal(CONTEXT_RETIRED_ENTRY, readerEntry);
});
