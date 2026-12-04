import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import type { ToolDef } from "../../src/ports/tool.ts";
import {
  assertJsonRoundTrip,
  makeChildToolContext,
  makeStubServices,
  makeToolContext,
  registerOne,
  serviceError,
} from "./stub-services.ts";

test("stubs record calls and return a default ok value", async () => {
  const s = makeStubServices();
  const out = await s.inspection.inspect("reviewer");
  assert.equal(out.ok, true);
  assert.deepEqual(s.inspection.callsOf("inspect"), [["reviewer"]]);
});

test("setResult and fail script one method without touching the others", async () => {
  const s = makeStubServices();
  s.peers.fail("list", serviceError({ code: "peers_unavailable" }));
  const out = await s.peers.list();
  assert.equal(out.ok === false && out.error.code, "peers_unavailable");
  assert.equal((await s.peers.message({ peer: "p", message: "m" })).ok, true);
});

test("contexts carry DEFAULTS, a fake clock and the stubs; child context adds the runtime", () => {
  const o = makeToolContext();
  assert.equal(o.ctx.clock, o.clock);
  assert.equal(o.ctx.settings.delegation.allowAgentCwdOverride, false);
  const c = makeChildToolContext();
  assert.equal(c.ctx.scope.isChild, true);
  assert.equal(c.ctx.child, c.child);
});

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

test("assertJsonRoundTrip accepts plain schemas and rejects pattern, RegExp and functions", () => {
  assertJsonRoundTrip(Type.Object({ a: Type.Optional(Type.Array(Type.String())) }));
  assert.throws(() => assertJsonRoundTrip(Type.String({ pattern: "^a$" })), /pattern/);
  assert.throws(() => assertJsonRoundTrip({ x: /a/ }), /RegExp/);
  assert.throws(() => assertJsonRoundTrip({ x: undefined }));
});
