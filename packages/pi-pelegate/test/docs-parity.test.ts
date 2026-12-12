// Documentation parity: docs/tools.md and the pelegate-guide skill list every registered tool and
// command, and nothing else (design section 7). Names come from the three registries, never from
// a literal list here, so adding a registry line without documentation fails this test.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CHILD_TOOLS } from "@jszaday/pelegate/child-tools/registry";
import { COMMANDS } from "../src/commands/registry.ts";
import { COMMON_TOOLS } from "@jszaday/pelegate/tools/common-registry";
import { TOOLS } from "@jszaday/pelegate/tools/registry";

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), "utf8");

/** H3 headings of one `## <group>` section; each must hold only a backticked name. */
export function entryNames(markdown: string, group: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.indexOf(`## ${group}`);
  assert.notEqual(start, -1, `docs/tools.md has no "## ${group}" group; add it.`);
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (!line.startsWith("### ")) continue;
    const match = /^### `([^`\s]+)`$/.exec(line);
    assert.ok(match, `Entry heading "${line}" must hold only a backticked name.`);
    names.push(match[1]!);
  }
  return names;
}

/** Leading backticked names of the bullets under `## Tool reference` in the skill. */
export function skillToolNames(markdown: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.indexOf("## Tool reference");
  assert.notEqual(start, -1, 'The skill has no "## Tool reference" section; add it.');
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (!line.startsWith("- ")) continue;
    const match = /^- `([^`\s]+)`/.exec(line);
    assert.ok(match, `Tool reference bullet "${line}" must start with a backticked tool name.`);
    names.push(match[1]!);
  }
  return names;
}

const sorted = (names: readonly string[]): string[] => [...names].sort();

function assertSameSet(actual: readonly string[], expected: readonly string[], what: string): void {
  const missing = expected.filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.includes(name));
  const duplicated = actual.filter((name, i) => actual.indexOf(name) !== i);
  assert.deepEqual(
    { missing, extra, duplicated },
    { missing: [], extra: [], duplicated: [] },
    `${what}: add an entry for each missing name, remove each extra one, and list each name once.`,
  );
  assert.deepEqual(sorted(actual), sorted(expected));
}

const toolsDoc = read("../../docs/tools.md");
const skillDoc = read("skills/pelegate-guide/SKILL.md");

test("docs/tools.md owner tool entries equal the owner tool registry", () => {
  assertSameSet(
    entryNames(toolsDoc, "Owner tools"),
    TOOLS.map((tool) => tool.name),
    "docs/tools.md ## Owner tools",
  );
});

test("docs/tools.md child tool entries equal the child tool registry", () => {
  assertSameSet(
    entryNames(toolsDoc, "Child tools"),
    CHILD_TOOLS.map((tool) => tool.name),
    "docs/tools.md ## Child tools",
  );
});

test("docs/tools.md common tool entries equal the common tool registry", () => {
  assertSameSet(
    entryNames(toolsDoc, "Common tools"),
    COMMON_TOOLS.map((tool) => tool.name),
    "docs/tools.md ## Common tools",
  );
});

test("docs/tools.md command entries equal the command registry, with the leading slash", () => {
  assertSameSet(
    entryNames(toolsDoc, "Commands"),
    COMMANDS.map((command) => `/${command.name}`),
    "docs/tools.md ## Commands",
  );
});

test("the skill's tool reference equals owner tools plus child tools", () => {
  assertSameSet(
    skillToolNames(skillDoc),
    [...TOOLS, ...CHILD_TOOLS, ...COMMON_TOOLS].map((tool) => tool.name),
    "skills/pelegate-guide/SKILL.md ## Tool reference",
  );
});

test("the registries have no duplicate names across owner and child tools", () => {
  const names = [...TOOLS, ...CHILD_TOOLS, ...COMMON_TOOLS].map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
});

test("negative control: the parsers report a missing, an extra and a malformed entry", () => {
  const doc = "## Owner tools\n\n### `a`\n\n### `b`\n\n## Child tools\n\n### `c`\n";
  assert.deepEqual(entryNames(doc, "Owner tools"), ["a", "b"]);
  const diffOf = (actual: string[], expected: string[]) => {
    try {
      assertSameSet(actual, expected, "doc");
    } catch (error) {
      return (error as assert.AssertionError).actual;
    }
    return undefined;
  };
  assert.deepEqual(diffOf(["a"], ["a", "b"]), { missing: ["b"], extra: [], duplicated: [] });
  assert.deepEqual(diffOf(["a", "x"], ["a"]), { missing: [], extra: ["x"], duplicated: [] });
  assert.deepEqual(diffOf(["a", "a"], ["a"]), { missing: [], extra: [], duplicated: ["a"] });
  assert.throws(
    () => entryNames("## Owner tools\n### delegate_agent\n", "Owner tools"),
    /backticked/,
  );
  assert.throws(() => skillToolNames("## Tool reference\n- delegate_agent: x\n"), /backticked/);
});
