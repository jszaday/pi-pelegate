import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULTS } from "../settings/schema.ts";
import { createDefinitionCatalog } from "./catalog.ts";

// The delegation service retries a resume without its stored thinking level when the catalog's
// own check rejects it, and recognises that rejection by this message prefix
// (services/delegation.ts, THINKING_REFUSAL_PREFIX). This pins the coupling through the real catalog.
test("the real catalog rejects an unknown thinking level with the message the resume path matches", async () => {
  const catalog = createDefinitionCatalog({
    source: {
      roots: () => ({ builtin: "/none/builtin", global: "/none/global" }),
      resolveSkills: async () => [],
    },
    parseFrontmatter: () => ({ frontmatter: {}, body: "" }),
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  const definition = {
    name: "d",
    path: "/defs/d.md",
    origin: "global" as const,
    frontmatter: {},
    body: "",
  };
  await assert.rejects(
    catalog.plan(definition, { cwd: "/work", thinking: "turbo" }),
    (error: Error) => error.message.startsWith("Thinking level"),
  );
  const ok = await catalog.plan(definition, { cwd: "/work", thinking: "high" });
  assert.ok(ok.args.includes("high"));
  await ok.dispose();
});
