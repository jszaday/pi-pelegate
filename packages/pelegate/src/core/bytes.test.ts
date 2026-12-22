import assert from "node:assert/strict";
import test from "node:test";
import { utf8Bytes } from "./bytes.ts";

test("utf8Bytes counts bytes, not characters", () => {
  assert.equal(utf8Bytes("abc"), 3);
  assert.equal(utf8Bytes("é"), 2);
});
