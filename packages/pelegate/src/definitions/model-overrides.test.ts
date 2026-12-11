import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedOverrideModels,
  assertModelOverrideAllowed,
  modelToken,
} from "./model-overrides.ts";

const m = (provider: string, id: string) => ({ provider, id });
const off = { allowAgentModelOverrides: false, allowedAgentModels: [] as string[] };
const on = (allowed: string[] = []) => ({
  allowAgentModelOverrides: true,
  allowedAgentModels: allowed,
});

test("model tokens are provider/id", () => {
  assert.equal(modelToken(m("acme", "fast")), "acme/fast");
});

test("no models may be requested while overrides are off", () => {
  assert.deepEqual(allowedOverrideModels([m("a", "x")], [], off), []);
});

test("an allowlist narrows to its tokens; without one the pi scope applies", () => {
  const available = [m("a", "x"), m("a", "y"), m("b", "z")];
  assert.deepEqual(allowedOverrideModels(available, [], on(["a/y", "b/z", "c/none"])), [
    m("a", "y"),
    m("b", "z"),
  ]);
  assert.deepEqual(allowedOverrideModels(available, [], on()), available);
  assert.deepEqual(allowedOverrideModels(available, [m("b", "z")], on()), [m("b", "z")]);
});

test("tokens that collide case-insensitively are dropped", () => {
  const available = [m("a", "Model"), m("a", "model"), m("a", "other")];
  assert.deepEqual(allowedOverrideModels(available, [], on()), [m("a", "other")]);
});

test("assertModelOverrideAllowed refuses with cause and action", () => {
  assert.throws(
    () => assertModelOverrideAllowed("a/x", off),
    /allowAgentModelOverrides is false.*set delegation\.allowAgentModelOverrides/s,
  );
  assert.throws(
    () => assertModelOverrideAllowed("a/x", on(["a/y"])),
    /not in delegation\.allowedAgentModels \(a\/y\).*add it/s,
  );
  assert.doesNotThrow(() => assertModelOverrideAllowed("a/y", on(["a/y"])));
  assert.doesNotThrow(() => assertModelOverrideAllowed("anything", on()));
});
