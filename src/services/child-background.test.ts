import assert from "node:assert/strict";
import { test } from "node:test";

import { noteRunningTasks, runningTasksNotice } from "./child-background.ts";

test("noteRunningTasks: command lines and descriptions are redacted and one line", () => {
  const { runningTasks } = noteRunningTasks(
    [
      {
        id: "bg1",
        command: "GITHUB_TOKEN=ghp_AAAA1111 ci-deploy\n  psql postgres://user:pass@db/x",
        description: "deploy with Bearer abc.def",
      },
    ],
    4096,
  );
  const text = JSON.stringify(runningTasks);
  assert.ok(!/ghp_AAAA|user:pass|abc\.def/.test(text), text);
  assert.ok(!runningTasks[0]!.command.includes("\n"));
  assert.match(runningTasks[0]!.command, /ci-deploy psql postgres:\/\/\[REDACTED\]@db\/x/);
});

test("noteRunningTasks: one task with a huge command and description stays near the budget", () => {
  const huge = "z".repeat(50_000);
  const { runningTasks } = noteRunningTasks(
    [{ id: "bg1", command: huge, description: huge }],
    1024,
  );
  const size = new TextEncoder().encode(JSON.stringify(runningTasks[0])).length;
  assert.ok(size < 1024 + 200, `size ${size}`);
});

test("runningTasksNotice: drops task lines to fit maxBytes, counts them, and stays within it", () => {
  const runningTasks = Array.from({ length: 6 }, (_, i) => ({
    id: `bg${i}`,
    command: `sleep ${"9".repeat(40)}`,
  }));
  const whole = runningTasksNotice({ runningTasks });
  const size = (lines: string[]) => new TextEncoder().encode(lines.join("\n")).length;
  const max = size(whole) - 100;
  const cut = runningTasksNotice({ runningTasks }, max);
  assert.ok(size(cut) <= max, `${size(cut)} > ${max}`);
  const shown = cut.filter((l) => l.startsWith("- bg")).length;
  assert.match(cut.join("\n"), new RegExp(`- \\.\\.\\. and ${6 - shown} more`));
  assert.match(cut[0]!, /6 background task/);
  assert.match(cut.at(-1)!, /resume_agent/);
});

test("runningTasksNotice: the footer promises a hold only when one applies", () => {
  const runningTasks = [{ id: "bg1", command: "sleep 25" }];
  const held = runningTasksNotice({ runningTasks }, undefined, 300000).join("\n");
  assert.match(held, /held open until they end or delegation.closeOnResultHoldMs expires/);
  for (const holdMs of [undefined, 0]) {
    const text = runningTasksNotice({ runningTasks }, undefined, holdMs).join("\n");
    assert.doesNotMatch(text, /held open/);
    assert.match(text, /Closing its terminal .* stops them/);
  }
});
