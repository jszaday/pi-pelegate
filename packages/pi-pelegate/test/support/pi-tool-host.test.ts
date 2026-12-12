import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import type { ToolDef } from "@jszaday/pelegate/ports/tool";
import { registerOne } from "./pi-tool-host.ts";

test("registerOne runs a def through the real adapter", async () => {
  const schema = Type.Object({ a: Type.String() });
  const def: ToolDef<typeof schema> = {
    name: "echo",
    label: "echo",
    description: "echo",
    parameters: schema,
    execute: async (p) => ({ text: p.a, isError: p.a === "bad" }),
  };
  const t = registerOne(def);
  assert.deepEqual(t.properties(), ["a"]);
  assert.deepEqual(await t.run({ a: "hi" }), { text: "hi", isError: false, details: {} });
  assert.equal((await t.run({ a: "bad" })).isError, true);
});
