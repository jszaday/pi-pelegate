import assert from "node:assert/strict";
import { test } from "node:test";

import { noteRunningTasks } from "./child-background.ts";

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
