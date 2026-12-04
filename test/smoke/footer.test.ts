// The smoke's footer reader (scripts/smoke/footer.ts). Runs by default: pure, no processes.

import assert from "node:assert/strict";
import test from "node:test";
import { footerDepths } from "../../scripts/smoke/footer.ts";

const LABELS = ["relay-1", "relay-2", "poet"];

test("footer: nested rows are read with their depth", () => {
  const screen = [
    "some conversation mentioning relay-2 and poet",
    "◉ · 12s",
    "└─ ⠋ smoke-relay  relay-1  running",
    "   └─ ⠋ smoke-relay  relay-2",
    "      └─ ◌ smoke-relay  poet",
  ].join("\n");
  assert.deepEqual(
    [...footerDepths(screen, LABELS, "smoke-relay")],
    [
      ["relay-1", 1],
      ["relay-2", 2],
      ["poet", 3],
    ],
  );
});

test("footer: a flat footer is read as depth 1 (negative control for the nesting check)", () => {
  const screen = [
    "├─ ⠋ smoke-relay  relay-1",
    "├─ ⠋ smoke-relay  relay-2",
    "└─ ◌ smoke-relay  poet",
  ].join("\n");
  const depths = footerDepths(screen, LABELS, "smoke-relay");
  assert.equal(depths.get("poet"), 1);
  assert.equal(footerDepths("relay-1 poet", LABELS, "smoke-relay").size, 0, "prose is not a row");
});
