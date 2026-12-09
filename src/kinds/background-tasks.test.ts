import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { AgentStateSchema } from "../store/schemas.ts";
import { summarizeTasks } from "./background-tasks.ts";

const task = (id: string) => ({ id, command: "sleep 1" });

test("summarizeTasks: counts every task, names at most eight, and never names an unsafe id", () => {
  assert.equal(summarizeTasks([]), undefined);
  const many = summarizeTasks(Array.from({ length: 12 }, (_, i) => task(`bg${i + 1}`)))!;
  assert.equal(many.count, 12);
  assert.equal(many.ids.length, 8);
  const odd = summarizeTasks([task("bg1"), task("x".repeat(33)), task("a\u001b[31mb"), task("")])!;
  assert.deepEqual(odd, { count: 4, ids: ["bg1"] });
});

test("state schema: published task ids are bounded and safe; a long or control-character id is refused", () => {
  const base = {
    version: 1,
    runId: "11111111-1111-4111-8111-111111111111",
    ownerSessionId: "o",
    scopeId: "s",
    label: "w",
    piSessionId: "p",
    definition: "d",
    cwd: "/w",
    depth: 1,
    lifecycle: "running",
    updatedAt: 1,
  };
  const ok = (ids: string[]) =>
    Value.Check(AgentStateSchema, { ...base, backgroundTasks: { count: ids.length, ids } });
  assert.equal(ok(["bg1", "job_2-x"]), true);
  assert.equal(ok(["x".repeat(33)]), false);
  assert.equal(ok(["a\u001b[0m"]), false);
  assert.equal(ok(["bg a"]), false);
});
