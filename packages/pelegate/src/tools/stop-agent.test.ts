import assert from "node:assert/strict";
import { test } from "node:test";
import type { StopResult } from "../ports/services.ts";
import { stopAgent } from "./stop-agent.ts";

const stopped = async (extra: Partial<StopResult>): Promise<string> => {
  const value = { label: "a", stopped: ["a"], removed: [], tasks: [], warnings: [], ...extra };
  const ctx = { services: { delegation: { stop: async () => ({ ok: true, value }) } } };
  const result = await stopAgent.execute({ agent: "a" }, ctx as never, undefined);
  return result.text;
};

test("a stopped Claude Code agent is not offered resume_agent", async () => {
  const text = await stopped({ claude: true });
  assert.match(text, /ran on Claude Code, which cannot be resumed.*delegate_agent/);
  assert.doesNotMatch(text, /resume_agent|bg_kill/);
  // Negative controls: a pi agent keeps its advice.
  assert.match(await stopped({ sessionFile: "/s/a.jsonl" }), /resume_agent can continue it/);
  assert.match(await stopped({}), /resume_agent cannot continue/);
});
