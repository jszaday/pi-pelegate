import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedOverrideModels,
  assertModelOverrideAllowed,
  matchesModelPattern,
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

test("patterns: * matches any run including /, everything else is literal and case-sensitive", () => {
  assert.equal(matchesModelPattern("a/x", "a/x"), true);
  assert.equal(matchesModelPattern("a/x", "a/xy"), false);
  assert.equal(matchesModelPattern("anthropic/*", "anthropic/claude-haiku-4"), true);
  assert.equal(matchesModelPattern("anthropic/*", "anthropic/"), true);
  assert.equal(matchesModelPattern("anthropic/*", "openai/gpt"), false);
  assert.equal(matchesModelPattern("*haiku*", "anthropic/claude-haiku-4"), true);
  assert.equal(matchesModelPattern("*haiku*", "anthropic/claude-sonnet"), false);
  assert.equal(matchesModelPattern("a/*/c", "a/b/b/c"), true);
  assert.equal(matchesModelPattern("a*b*c", "acb"), false);
  assert.equal(matchesModelPattern("a*ab*b", "ab"), false, "parts may not overlap");
  assert.equal(matchesModelPattern("ab*ba", "aba"), false, "nor may the two ends");
  assert.equal(
    matchesModelPattern("a*bb*b", "axbb"),
    false,
    "the last part may not reuse a middle part",
  );
  assert.equal(matchesModelPattern("a*bb*b", "axbbb"), true);
  assert.equal(matchesModelPattern("*", "anything/at/all"), true);
  assert.equal(matchesModelPattern("Anthropic/*", "anthropic/x"), false);
  assert.equal(matchesModelPattern("a?/x", "ab/x"), false, "? is not a metacharacter");
  assert.equal(matchesModelPattern("a.c", "abc"), false, ". is not a metacharacter");
});

test("an allowlist of patterns admits matching models, in the list and in the assertion", () => {
  const available = [m("anthropic", "haiku"), m("openai", "gpt")];
  assert.deepEqual(allowedOverrideModels(available, [], on(["anthropic/*"])), [
    m("anthropic", "haiku"),
  ]);
  assert.doesNotThrow(() => assertModelOverrideAllowed("anthropic/sonnet", on(["anthropic/*"])));
  assert.throws(
    () => assertModelOverrideAllowed("openai/gpt", on(["anthropic/*", "*haiku*"])),
    /"openai\/gpt".*not in delegation\.allowedAgentModels.*patterns anthropic\/\*, \*haiku\*.*Add a matching pattern.*omit the model/s,
  );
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
    /not in delegation\.allowedAgentModels, which has the patterns a\/y.*Add a matching pattern/s,
  );
  assert.doesNotThrow(() => assertModelOverrideAllowed("a/y", on(["a/y"])));
  assert.doesNotThrow(() => assertModelOverrideAllowed("anything", on()));
});
