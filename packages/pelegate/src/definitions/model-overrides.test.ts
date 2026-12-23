import assert from "node:assert/strict";
import test from "node:test";
import { assertModelOverrideAllowed, matchesModelPattern } from "./model-overrides.ts";

const off = { allowAgentModelOverrides: false, allowedAgentModels: [] as string[] };
const on = (allowed: string[] = []) => ({
  allowAgentModelOverrides: true,
  allowedAgentModels: allowed,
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

test("an allowlist of patterns admits matching models", () => {
  assert.doesNotThrow(() => assertModelOverrideAllowed("anthropic/sonnet", on(["anthropic/*"])));
  assert.throws(
    () => assertModelOverrideAllowed("openai/gpt", on(["anthropic/*", "*haiku*"])),
    /"openai\/gpt".*not in delegation\.allowedAgentModels.*patterns anthropic\/\*, \*haiku\*.*Add a matching pattern.*omit the model/s,
  );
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
