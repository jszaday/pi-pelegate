import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseNeutralFrontmatter } from "../adapters/neutral-frontmatter.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { definitionDelegationEnabled } from "./agent-definitions.ts";
import { createDefinitionCatalog } from "./catalog.ts";
import { refuseProjectDefinitions } from "./project-refusals.ts";

const md = (frontmatter: string) => `---\n${frontmatter}\n---\n`;

/** A catalog over the three layers, each a map of file name to content. */
async function catalogOf(
  t: TestContext,
  layers: {
    builtin?: Record<string, string>;
    global?: Record<string, string>;
    project?: Record<string, string>;
  },
  maxFileBytes = DEFAULTS.delegation.definitionFileMaxBytes,
) {
  const dir = await mkdtemp(join(tmpdir(), "pelegate-unapplied-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const roots = {
    builtin: join(dir, "builtin"),
    global: join(dir, "global"),
    project: join(dir, "project"),
  };
  for (const [layer, files] of Object.entries(layers))
    for (const [file, text] of Object.entries(files)) {
      const path = join(roots[layer as keyof typeof roots], file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    }
  const catalog = createDefinitionCatalog({
    source: { roots: () => roots, resolveSkills: async () => [] },
    parseFrontmatter: parseNeutralFrontmatter,
    getSettings: () => ({
      delegation: { ...DEFAULTS.delegation, definitionFileMaxBytes: maxFileBytes },
    }),
    requiredTools: (d) => [
      "await_owner",
      ...(definitionDelegationEnabled(d) ? ["delegate_agent", "resume_agent"] : []),
    ],
    tempRoot: join(dir, "tmp"),
  });
  const args = async (name = "t") => {
    const definition = await catalog.get(name, dir);
    assert.ok(definition, `${name} is listed`);
    return (await catalog.plan(definition, { cwd: dir })).args;
  };
  return { dir, roots, catalog, args };
}

const value = (args: string[], flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1]!.split(",") : [];

const layered = (t: TestContext, base: string, override: string) =>
  catalogOf(t, {
    builtin: { "t.md": md(`name: t\n${base}`) },
    global: { "t.md": md(`name: t\n${override}`) },
  });

test("an override with noTools leaves none of the tools beneath it", async (t) => {
  const pi = await (await layered(t, "tools: [read, bash]", "noTools: true")).args();
  assert.ok(pi.includes("--no-tools"));
  assert.deepEqual(value(pi, "--tools"), ["await_owner", "mcp__"]);
  const claude = await (
    await layered(t, "harness: claude\ntools: [read, bash]", "noTools: true")
  ).args();
  assert.deepEqual(value(claude, "--tools"), [""]);
  // Edits in the same override start from nothing.
  const added = await (
    await layered(t, "tools: [read, bash]", 'noTools: true\ntools: ["+grep"]')
  ).args();
  assert.deepEqual(value(added, "--tools"), ["grep", "await_owner", "mcp__"]);
});

test("a file that sets noTools and lists tools itself still grants them", async (t) => {
  const own = await catalogOf(t, {
    global: { "t.md": md("name: t\nnoTools: true\ntools: [read]") },
  });
  assert.deepEqual(value(await own.args(), "--tools"), ["read", "await_owner", "mcp__"]);
  const both = await layered(t, "tools: [bash]", "noTools: true\ntools: [read]");
  assert.deepEqual(value(await both.args(), "--tools"), ["read", "await_owner", "mcp__"]);
  const off = await layered(t, "tools: [read]", "noTools: false");
  assert.deepEqual(value(await off.args(), "--tools"), ["read", "await_owner", "mcp__"]);
});

test("an override with noBuiltinTools drops the built-in tools beneath it only", async (t) => {
  const fx = await layered(t, "tools: [read, bash, my_extension]", "noBuiltinTools: true");
  assert.deepEqual(value(await fx.args(), "--tools"), ["my_extension", "await_owner", "mcp__"]);
  const edits = await layered(t, 'tools: ["+grep"]', "noBuiltinTools: true");
  assert.equal((await edits.args()).join(" ").includes("grep"), false);
});

test("an override gates a tool that is granted beneath it", async (t) => {
  for (const [base, kept] of [
    ["tools: [read, write]", ["read"]],
    ["tools: [write]", []],
    ['tools: ["+write"]', undefined],
  ] as const) {
    const fx = await layered(t, base, "approvalTools: [write]");
    const listing = await fx.catalog.list(fx.dir);
    assert.deepEqual(listing.warnings, [], base);
    const definition = (await fx.catalog.get("t", fx.dir))!;
    assert.deepEqual(definition.frontmatter.approvalTools, ["write"], base);
    // Emptied "+name" edits leave the default set; an emptied plain list grants nothing.
    assert.deepEqual(definition.frontmatter.tools, kept, base);
    const plan = await fx.catalog.plan(definition, { cwd: fx.dir });
    assert.deepEqual(plan.approvalTools, ["write"]);
    assert.ok(plan.args.join(" ").includes("write"), "the gated tool is still offered");
  }
  const plus = await layered(t, "tools: [read, write]", 'approvalTools: ["+write"]');
  assert.deepEqual((await plus.catalog.get("t", plus.dir))!.frontmatter.tools, ["read"]);
});

test("a gate that cannot be applied stops the launch", async (t) => {
  for (const [base, override] of [
    ["tools: [read, write]", "tools: [read, write]\napprovalTools: [write]"],
    ["excludeTools: [write]", "approvalTools: [write]"],
    ['tools: ["wri*"]', "approvalTools: [write]"],
  ] as const) {
    const fx = await layered(t, base, override);
    assert.equal(await fx.catalog.get("t", fx.dir), undefined, override);
    const { refused, warnings } = await fx.catalog.list(fx.dir);
    assert.match(refused!.get("t")!.cause, /global.t\.md is for agent "t".*field approvalTools/u);
    assert.match(refused!.get("t")!.action, /^Fix .*global.t\.md, or remove it/u);
    assert.ok(warnings.some((w) => w.includes('Agent "t" cannot be started')));
  }
});

const BROKEN: Record<string, [file: string, text: string]> = {
  "an unknown value": ["t.md", md("name: t\nharness: cluade\ntools: []")],
  "YAML this reader does not take": ["t.md", md("name: t\ndescription: >\n  less\ntools: []")],
  "a name line this reader does not take": ["x.md", md('name: "t\ntools: []')],
  "no name line": ["t.md", md("nmae: t\ntools: []")],
  "no closing fence": ["x.md", "---\nname: t\ntools: []\n"],
  "an empty tools line": ["t.md", md("name: t\ntools:")],
};

test("an override that cannot be applied stops its role and no other", async (t) => {
  for (const [what, [file, text]] of Object.entries(BROKEN)) {
    const fx = await catalogOf(t, {
      builtin: {
        "t.md": md("name: t\ntools: [read, bash]"),
        "u.md": md("name: u\ntools: [read]"),
      },
      global: { [file]: text },
      // A later layer does not stand in for the one that was not applied.
      project: { "t.md": md("name: t\ndescription: later") },
    });
    const { definitions, refused } = await fx.catalog.list(fx.dir);
    assert.deepEqual(
      definitions.map((d) => d.name),
      ["u"],
      what,
    );
    assert.deepEqual([...refused!.keys()], ["t"], what);
    assert.equal(await fx.catalog.get("t", fx.dir), undefined, what);
    await fx.args("u");
  }
});

test("two files of one name in a directory stop the role beneath and name both", async (t) => {
  const fx = await catalogOf(t, {
    builtin: { "t.md": md("name: t\ntools: [read, bash]") },
    global: { "a.md": md("name: t"), "b.md": md("name: t\nnoTools: true") },
  });
  const why = (await fx.catalog.list(fx.dir)).refused!.get("t")!;
  assert.match(why.cause, /a\.md and .*b\.md in one directory both name agent "t"/u);
  assert.equal(why.action, "Keep one of the two files, then try again.");
  assert.doesNotMatch(`${why.cause} ${why.action}`, /override|beneath/u);
});

test("an override that is too large or cannot be read stops its role", async (t) => {
  const big = await catalogOf(
    t,
    {
      builtin: { "t.md": md("name: t") },
      global: { "x.md": md(`name: t\ndescription: ${"x".repeat(200)}`) },
    },
    100,
  );
  assert.ok((await big.catalog.list(big.dir)).refused?.has("t"));
  const gone = await catalogOf(t, {
    builtin: { "t.md": md("name: t") },
    global: { "u.md": md("name: u") },
  });
  await symlink(join(gone.dir, "nowhere"), join(gone.roots.global, "t.md"));
  assert.ok((await gone.catalog.list(gone.dir)).refused?.has("t"));
});

test("a broken file with no other file of its name is only skipped", async (t) => {
  const fx = await catalogOf(t, {
    builtin: { "t.md": md("name: t") },
    global: { "own.md": md("name: own\ndescription: >\n  x"), "v.md": md("nmae: v") },
  });
  const listing = await fx.catalog.list(fx.dir);
  assert.equal(listing.refused, undefined);
  assert.deepEqual(
    listing.definitions.map((d) => d.name),
    ["t"],
  );
  assert.equal(listing.warnings.filter((w) => w.includes("was skipped")).length, 2);
});

/** UTF-16 little endian with its byte order mark, as some Windows editors save. */
const utf16 = (text: string) => Buffer.from(`\u{FEFF}${text}`, "utf16le");

const NO_FENCE: Record<string, [file: string, text: string | Buffer]> = {
  "the first fence missing": ["x.md", "name: t\ntools: []\n---\n"],
  "UTF-16": ["x.md", utf16(md("name: t\ntools: []"))],
  "a comment above the fence": ["x.md", `# narrowed\n${md("name: t\ntools: []")}`],
  "an HTML comment above the fence": ["x.md", `<!--\nnarrowed\n-->\n${md("name: t\ntools: []")}`],
  "a byte order mark": ["x.md", `\u{FEFF}${md("name: t\ndescription: >\n  x")}`],
  "CRLF line ends": ["x.md", md("name: t\ndescription: >\n  x").replaceAll("\n", "\r\n")],
  "CR line ends and no first fence": ["x.md", "name: t\rtools: []\r---\r"],
  "UTF-16 and no name line": ["t.md", utf16("tools: []\n")],
  "a colon in the name": ["t.md", md("name: t: narrowed\ntools: []")],
  "text after the quoted name": ["t.md", md('name: "t" (read only)\ntools: []')],
  "an anchor on the name": ["t.md", md("name: &n t\ndescription: >")],
  "a tag on the name": ["t.md", md("name: !!str t\ndescription: >")],
  "a block scalar name": ["t.md", md("name: >-\n  t\ndescription: >")],
};

test("a damaged fence or name line does not let the definition beneath run", async (t) => {
  for (const [what, [file, text]] of Object.entries(NO_FENCE)) {
    const fx = await catalogOf(t, { builtin: { "t.md": md("name: t\ntools: [read, bash]") } });
    await mkdir(fx.roots.global, { recursive: true });
    await writeFile(join(fx.roots.global, file), text);
    assert.ok((await fx.catalog.list(fx.dir)).refused?.has("t"), what);
  }
});

test("a file whose name was read counts for that name and not for its file name", async (t) => {
  for (const text of [
    md("name: helper\nharness: cluade"),
    // The parser refuses the file, and the name line alone still reads.
    md("name: helper\ndescription: >\n  x"),
  ]) {
    const fx = await catalogOf(t, {
      builtin: { "t.md": md("name: t"), "h.md": md("name: helper") },
      global: { "t.md": text },
    });
    const { refused } = await fx.catalog.list(fx.dir);
    assert.deepEqual([...refused!.keys()], ["helper"], text);
  }
});

test("the name the parser gave counts even where no name line shows it", async (t) => {
  const fx = await catalogOf(t, {
    builtin: { "t.md": md("name: t") },
    global: { "x.md": "---\n{name: t, harness: cluade}\n---\n" },
  });
  const catalog = createDefinitionCatalog({
    source: { roots: () => fx.roots, resolveSkills: async () => [] },
    // A flow mapping, which pi's parser reads and the neutral one does not.
    parseFrontmatter: (content) =>
      content.includes("{")
        ? { frontmatter: { name: "t", harness: "cluade" }, body: "" }
        : parseNeutralFrontmatter(content),
    getSettings: () => ({ delegation: DEFAULTS.delegation }),
  });
  assert.ok((await catalog.list(fx.dir)).refused?.has("t"));
});

test("a file that is plainly no definition stops no role but one of its own name", async (t) => {
  const readme = [
    "# Agents",
    "",
    "---",
    "Write one file per role, for example:",
    "",
    "```markdown",
    "name: t",
    "```",
  ].join("\n");
  const plain = `How to write a definition.\n\n${md("name: t")}`;
  for (const text of [readme, plain]) {
    const fx = await catalogOf(t, {
      builtin: { "t.md": md("name: t") },
      global: { "README.md": text },
    });
    const listing = await fx.catalog.list(fx.dir);
    assert.equal(listing.refused, undefined, text);
    assert.equal(listing.definitions.length, 1);
  }
  const own = await catalogOf(t, {
    builtin: { "README.md": md("name: README") },
    global: { "README.md": plain },
  });
  assert.deepEqual([...(await own.catalog.list(own.dir)).refused!.keys()], ["README"]);
});

test("a file above a broken one of its name is refused, however complete", async (t) => {
  for (const upper of ["name: t\ndescription: partial", "name: t\ntools: []\nharness: pi"]) {
    const fx = await catalogOf(t, {
      global: { "t.md": md("name: t\ntools: [read]\nharness: cluade") },
      project: { "t.md": md(upper) },
    });
    const { definitions, refused } = await fx.catalog.list(fx.dir);
    assert.deepEqual(definitions, [], upper);
    assert.match(
      refused!.get("t")!.cause,
      /global.t\.md is for agent "t".*project.t\.md lies above/u,
    );
    assert.match(refused!.get("t")!.action, /^Fix .*global.t\.md/u);
  }
});

test("a refused role still counts as one that agents lists may name", async (t) => {
  const fx = await catalogOf(t, {
    builtin: { "t.md": md("name: t"), "u.md": md("name: u\nagents: [t]") },
    global: { "t.md": md("name: t\nharness: cluade") },
  });
  const { warnings } = await fx.catalog.list(fx.dir);
  assert.equal(
    warnings.some((w) => w.includes("which no definition provides")),
    false,
  );
});

test("the project refusals of a Claude Code child keep the unapplied ones", async (t) => {
  const fx = await catalogOf(t, {
    builtin: { "t.md": md("name: t") },
    global: { "t.md": md("name: t\nharness: cluade") },
  });
  const wrapped = refuseProjectDefinitions(fx.catalog, {
    projectRoot: () => join(fx.dir, "no-project"),
    parseFrontmatter: parseNeutralFrontmatter,
    maxFileBytes: () => DEFAULTS.delegation.definitionFileMaxBytes,
    allowed: ["t"],
    applies: () => true,
  });
  assert.ok((await wrapped.list(fx.dir)).refused?.has("t"));
});

test("+delegate_agent gives delegation back to a Claude Code definition", async (t) => {
  const base = 'harness: claude\nagents: [t]\ntools: ["-delegate_agent"]';
  const denied = "mcp__pelegate__delegate_agent";
  const restored = await layered(t, base, 'tools: ["+delegate_agent"]');
  assert.deepEqual((await restored.catalog.list(restored.dir)).warnings, []);
  assert.equal(value(await restored.args(), "--disallowedTools").includes(denied), false);
  const kept = await layered(t, base, "description: still without");
  assert.ok(value(await kept.args(), "--disallowedTools").includes(denied));
});
