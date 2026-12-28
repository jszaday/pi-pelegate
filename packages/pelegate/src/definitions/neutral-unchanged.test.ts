// Adding `harness: any` changes nothing about other definitions: the expected arguments were taken
// from the code before it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DefinitionFrontmatter } from "../ports/definitions.ts";
import { definitionLaunchArgs } from "./launch-args.ts";

const SAMPLES: [Partial<DefinitionFrontmatter>, string[]][] = [
  [{}, ["--no-context-files", "--no-skills"]],
  [
    {
      model: "anthropic/claude-sonnet-5-6",
      thinking: "high",
      tools: ["read", "bash"],
      excludeTools: ["bash"],
    },
    [
      "--model",
      "anthropic/claude-sonnet-5-6",
      "--thinking",
      "high",
      "--no-context-files",
      "--tools",
      "read,bash,await_owner,mcp__",
      "--exclude-tools",
      "bash,mcp__",
      "--no-skills",
    ],
  ],
  [
    { tools: ["+grep", "-write"], approvalTools: ["edit"] },
    [
      "--no-context-files",
      "--tools",
      "+grep,-write,+await_owner,+edit",
      "--exclude-tools",
      "write",
      "--no-skills",
    ],
  ],
  [
    { tools: [], skills: [], noExtensions: true, inheritProjectContext: true },
    [
      "--no-tools",
      "--tools",
      "await_owner,mcp__",
      "--exclude-tools",
      "mcp__",
      "--no-skills",
      "--no-extensions",
    ],
  ],
  [
    { noTools: true, noBuiltinTools: true },
    [
      "--no-context-files",
      "--no-tools",
      "--no-builtin-tools",
      "--tools",
      "await_owner,mcp__",
      "--exclude-tools",
      "mcp__",
      "--no-skills",
    ],
  ],
  [
    { harness: "claude", model: "sonnet", tools: ["read", "bash"] },
    [
      "--model",
      "sonnet",
      "--tools",
      "Read,Bash",
      "--allowedTools",
      "Read,Bash",
      "--permission-mode",
      "dontAsk",
      "--no-chrome",
      "--disallowedTools",
      "mcp__claude-artifacts,mcp__computer-use,mcp__claude-in-chrome,mcp__ide,mcp__workspace,mcp__Claude_Preview,mcp__Claude_Browser,Glob,Grep",
    ],
  ],
];

test("an untranslated harness any never becomes arguments", () => {
  const frontmatter = { name: "s", harness: "any" as const, tools: [] };
  assert.throws(
    () =>
      definitionLaunchArgs(
        { name: "s", path: "/s.md", origin: "global", body: "", frontmatter },
        {},
      ),
    /harness any reached the launch arguments untranslated/,
  );
});

test("existing definitions get the arguments they got before", () => {
  for (const [fields, expected] of SAMPLES) {
    const frontmatter = { name: "s", ...fields };
    const args = definitionLaunchArgs(
      { name: "s", path: "/s.md", origin: "global", body: "", frontmatter },
      { requiredTools: ["await_owner"] },
    );
    assert.deepEqual(args, expected, JSON.stringify(fields));
  }
});
