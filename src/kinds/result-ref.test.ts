import assert from "node:assert/strict";
import test from "node:test";
import { canonicalResultRef, formatResultRef, parseResultRef } from "./result-ref.ts";

test("canonicalResultRef is `<scopeId>/<label>#<n>`, the form ResultBinding.canonicalRef stores", () => {
  assert.equal(canonicalResultRef("scope", "scout", 3), "scope/scout#3");
  // Negative control: it is the scope-qualified form, not the user-facing `result:` ref.
  assert.notEqual(canonicalResultRef("scope", "scout", 3), formatResultRef("scout", 3));
  assert.equal(parseResultRef(canonicalResultRef("scope", "scout", 3)), undefined);
});
