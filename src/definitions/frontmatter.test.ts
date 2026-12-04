import assert from "node:assert/strict";
import test from "node:test";
import { parseFrontmatter } from "./frontmatter.ts";

test("parses scalars, booleans, null and quoted strings", () => {
  const { frontmatter, body, hadFrontmatter } = parseFrontmatter(
    `---\nname: sample\ndescription: "Quoted: yes"\nmodel: 'it''s'\nenabled: false\nnoTools: true\nthinking: false\nretries: 3\nnothing:\nother: ~\n---\n\nBody text\n`,
  );
  assert.equal(hadFrontmatter, true);
  assert.deepEqual(frontmatter, {
    name: "sample",
    description: "Quoted: yes",
    model: "it's",
    enabled: false,
    noTools: true,
    thinking: false,
    retries: 3,
    nothing: null,
    other: null,
  });
  assert.equal(body, "Body text");
});

test("accepts a UTF-8 BOM and CRLF line endings", () => {
  const { frontmatter, body } = parseFrontmatter("﻿---\r\nname: bom\r\n---\r\nhello\r\n");
  assert.deepEqual(frontmatter, { name: "bom" });
  assert.equal(body, "hello");
});

test("loads compact, multiline flow and block lists", () => {
  const { frontmatter } = parseFrontmatter(
    `---\ntools: [read, bash]\nextensions: [npm:pi-web-access, "a b"]\nagents:\n  - scout\n  - reviewer\nmulti:\n  [\n    one,\n    two, # trailing comment\n  ]\nempty: []\n---\n`,
  );
  assert.deepEqual(frontmatter.tools, ["read", "bash"]);
  assert.deepEqual(frontmatter.extensions, ["npm:pi-web-access", "a b"]);
  assert.deepEqual(frontmatter.agents, ["scout", "reviewer"]);
  assert.deepEqual(frontmatter.multi, ["one", "two"]);
  assert.deepEqual(frontmatter.empty, []);
});

test("preserves opaque nested permission mappings", () => {
  const { frontmatter } = parseFrontmatter(
    `---\nname: p\npermission:\n  bash:\n    "git *": allow\n  edit: deny\n  flow: { a: 1, b: [x, y] }\n---\n`,
  );
  assert.deepEqual(frontmatter.permission, {
    bash: { "git *": "allow" },
    edit: "deny",
    flow: { a: 1, b: ["x", "y"] },
  });
});

test("reads literal and folded text blocks", () => {
  const { frontmatter } = parseFrontmatter(
    `---\nname: t\nliteral: |\n  one\n  two\nfolded: >-\n  a\n  b\nafter: x\n---\n`,
  );
  assert.equal(frontmatter.literal, "one\ntwo\n");
  assert.equal(frontmatter.folded, "a b");
  assert.equal(frontmatter.after, "x");
});

test("a file without a closed fence has no frontmatter and keeps its text", () => {
  const open = parseFrontmatter("---\nname: x\nno closing fence\n");
  assert.equal(open.hadFrontmatter, false);
  assert.deepEqual(open.frontmatter, {});
  assert.equal(parseFrontmatter("plain").body, "plain");
});

test("malformed YAML names the line and the action", () => {
  for (const [yaml, cause] of [
    ["name: [a, b", /unterminated flow collection/],
    ['name: "open', /unterminated double-quoted/],
    ["name: &anchor x", /anchors, aliases and tags/],
    ["a: 1\na: 2", /duplicate key "a"/],
    ["\tname: x", /tab indentation/],
    ["just text", /expected `key: value`/],
    ["list:\n  - a: b", /mappings inside lists/],
    ["__proto__: x", /__proto__/],
  ] as const)
    assert.throws(() => parseFrontmatter(`---\n${yaml}\n---\n`), cause, yaml);
  assert.throws(() => parseFrontmatter("---\nname: [a, b\n---\n"), /Fix the YAML syntax/);
});

test("a non-mapping root is rejected", () => {
  assert.throws(() => parseFrontmatter("---\n- a\n- b\n---\n"), /must be a YAML mapping/);
});

test("does not pollute prototypes", () => {
  parseFrontmatter("---\nname: x\n---\n");
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
