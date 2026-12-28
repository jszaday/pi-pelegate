// What a delegated Claude Code child may start in a project with definition files of its own, and
// what a definition that takes delegation away gets. The owner side is the real one; hc is fake.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { childOwner } from "../src/cli/owner-main.ts";
import { createProcessJournal } from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { KINDS } from "../src/kinds/registry.ts";
import { listAgents } from "../src/tools/list-agents.ts";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  serviceWorld,
  TEST_VERSION,
} from "./support/service-harness.ts";

const AS_ROOT = process.getuid?.() === 0 ? "root ignores file modes" : false;

async function child(
  t: TestContext,
  allowed: string[] = ["generalist"],
  env: Record<string, string> = {},
) {
  const w = serviceWorld();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pelegate-project-")));
  t.after(() => {
    w.cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  const projectDir = join(cwd, ".pi", "pelegate", "agents");
  const dataRoot = join(agentDir, "pelegate");
  mkdirSync(join(agentDir, "pelegate", "agents"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
  });
  const realRun = w.hc.run.bind(w.hc);
  const launched: string[] = [];
  const argvs: (readonly string[])[] = [];
  w.hc.run = async (params, signal) => {
    const terminal = await realRun(params, signal);
    launched.push(params.env.PELEGATE_MAILBOX!);
    argvs.push(params.argv);
    store.writeStartup(params.env.PELEGATE_MAILBOX!, {
      version: 1,
      status: "ready",
      runId: params.env.PELEGATE_RUN_ID!,
      ownerSessionId: params.env.PELEGATE_OWNER_SESSION_ID!,
      scopeId: params.env.PELEGATE_SCOPE!,
      label: params.env.PELEGATE_LABEL!,
      at: w.clock.now(),
    });
    return terminal;
  };
  const journal = createProcessJournal({
    dataRoot,
    settings: () => w.settings,
    clock: w.clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: TEST_VERSION,
    schedule: (fn) => fn(),
  });
  const bootstrap = { depth: 1, allowedDefinitions: allowed };
  const { owner } = childOwner({
    env: { PATH: "/usr/bin", ...env },
    extensionPath: "/opt/pelegate/src/index.ts",
    claudeMainPath: "/opt/pelegate/src/cli/main.ts",
    bundledAgentsDir: join(import.meta.dirname, "..", "src", "definitions", "agents"),
    host: {
      resolveCommand: async (command) => `/usr/bin/${command}`,
      pathKind: async () => "directory",
      runCommand: async () => ({ ok: true, stdout: "[]" }),
      readClaudeSettings: async () => ({ ok: true, files: [] }),
    },
    agentDir,
    cwd,
    projectTrusted: false,
    hc: w.hc,
    journal: () => journal,
  })({
    identity: {
      role: "child",
      sessionId: randomUUID(),
      scopeId: SCOPE_ID,
      depth: 1,
      agentDir,
      dataRoot,
      cwd,
      child: {
        mailbox: store.locate(SCOPE_ID, "lead"),
        runId: randomUUID(),
        ownerSessionId: OWNER_SESSION_ID,
        label: "lead",
        definition: "scout",
        allowedDefinitions: allowed,
      },
    },
    settings: w.settings,
    bootstrap,
    clock: w.clock,
    ids: w.ids,
    logger: w.logger,
    pelegateVersion: TEST_VERSION,
    notifier: () => ({ deliver: (_notice, ok) => ok?.(), alert: () => {} }),
    ownAuthority: {
      mayRun: () => false,
      granted: () => false,
      passUp: async () => ({ outcome: "refused", cause: "no" }),
    },
  });
  assert.ok(owner);
  return {
    w,
    store,
    launched,
    argvs,
    projectDir,
    project(file: string, content: string) {
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(join(projectDir, file), content);
      return join(projectDir, file);
    },
    global(name: string, fields: string) {
      writeFileSync(
        join(agentDir, "pelegate", "agents", `${name}.md`),
        `---\nname: ${name}\n${fields}\n---\nWork.\n`,
      );
    },
    async delegate(definition: string) {
      const pending = owner.services.delegation.delegate({
        definition,
        task: "look",
        label: "kid",
      });
      let done = false;
      void pending.finally(() => (done = true));
      for (let i = 0; i < 2000 && !done; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await w.clock.advanceAsync(10);
      }
      return pending;
    },
    async listing() {
      const out = await owner.services.inspection.listAgents();
      assert.ok(out.ok);
      return out.value;
    },
  };
}

for (const [said, refused] of [
  ["1", true],
  ["0", false],
  [undefined, true],
] as const) {
  test(`a project's restriction, a Claude child told ${said ?? "nothing"}: ${refused ? "refused" : "not refused"}`, async (t) => {
    const c = await child(
      t,
      ["generalist"],
      said === undefined ? {} : { PELEGATE_PROJECT_TRUSTED: said },
    );
    c.project("mine.md", "---\nname: generalist\ntools: [read]\n---\n");
    c.project("broken.md", "---\n{name: other}\n---\n");
    assert.equal((await c.delegate("generalist")).ok, !refused);
    assert.equal((await c.listing()).definitions.length, refused ? 0 : 1);
  });
}

for (const [how, fields] of [
  ["restricts", "tools: [read]"],
  ["disables", "enabled: false"],
] as const) {
  test(`a name the project ${how} is refused to a Claude child, and not offered`, async (t) => {
    const c = await child(t);
    const path = c.project("mine.md", `---\nname: generalist\n${fields}\n---\n`);
    const out = await c.delegate("generalist");
    assert.ok(!out.ok);
    assert.equal(out.error.code, "not_allowed");
    assert.ok(out.error.message.includes(path), out.error.message);
    assert.notEqual(out.error.action, "");
    assert.equal(c.launched.length, 0);
    const listing = await c.listing();
    assert.deepEqual(listing.definitions, []);
    assert.ok(listing.warnings.some((w) => /"generalist" cannot be started.*mine\.md/.test(w)));
  });
}

test("a project whose files name other agents still works", async (t) => {
  const c = await child(t);
  c.project("other.md", "---\nname: other\n---\n");
  c.project("notes.md", "No frontmatter.\n");
  assert.deepEqual(
    (await c.listing()).definitions.map((d) => d.name),
    ["generalist"],
  );
  assert.ok((await c.delegate("generalist")).ok);
  assert.equal(c.launched.length, 1);
});

test("a project file the parser refuses, with a plain name line, refuses that name only", async (t) => {
  const c = await child(t, ["generalist", "scout"]);
  c.project("mine.md", "---\nname: scout\ndescription: >\n  folded\n---\n");
  assert.deepEqual(
    (await c.listing()).definitions.map((d) => d.name),
    ["generalist"],
  );
});

test("a project file that names nobody for certain refuses every name", async (t) => {
  const c = await child(t);
  const path = c.project("broken.md", "---\n{name: other}\n---\n");
  const out = await c.delegate("generalist");
  assert.ok(!out.ok);
  assert.ok(out.error.message.includes(path), out.error.message);
  assert.equal(c.launched.length, 0);
  assert.deepEqual((await c.listing()).definitions, []);
});

test("an unreadable project file refuses every name", { skip: AS_ROOT }, async (t) => {
  const c = await child(t);
  const path = c.project("locked.md", "---\nname: other\n---\n");
  chmodSync(path, 0);
  const out = await c.delegate("generalist");
  assert.ok(!out.ok);
  assert.match(out.error.message, /could not all be read.*EACCES/);
  assert.equal(c.launched.length, 0);
});

for (const [how, content] of [
  // The parser takes `[it's]` for a list that runs on over the lines below it.
  [
    "swallows its name line",
    "---\ntags: [it's]\nname:\tgeneralist\nenabled:\tfalse\no:\tx's]\n---\n",
  ],
  ["gives no string name", "---\nname: 5\n---\n"],
] as const) {
  test(`a project file that parses but ${how} refuses every name`, async (t) => {
    const c = await child(t);
    const path = c.project("mine.md", content);
    const out = await c.delegate("generalist");
    assert.ok(!out.ok);
    assert.ok(out.error.message.includes(path), out.error.message);
    assert.notEqual(out.error.action, "");
    assert.equal(c.launched.length, 0);
  });
}

for (const [what, add] of [
  ["a dangling symlink", (dir: string) => symlinkSync("gone@host.1:2", join(dir, ".#mine.md"))],
  ["a symlink to a directory", (dir: string) => symlinkSync(dir, join(dir, "loop.md"))],
  ["a directory", (dir: string) => mkdirSync(join(dir, "folder.md"))],
  [
    "prose between --- rules",
    (dir: string) => writeFileSync(join(dir, "README.md"), "---\n\nNotes on agents.\n\n---\n"),
  ],
] as const) {
  test(`${what} among the project files refuses nothing`, async (t) => {
    const c = await child(t);
    mkdirSync(c.projectDir, { recursive: true });
    add(c.projectDir);
    assert.deepEqual((await c.listing()).warnings, []);
    assert.ok((await c.delegate("generalist")).ok);
  });
}

test("a project file over the size limit refuses every name", async (t) => {
  const c = await child(t);
  c.project("big.md", "x".repeat(c.w.settings.delegation.definitionFileMaxBytes + 1));
  const out = await c.delegate("generalist");
  assert.ok(!out.ok);
  assert.match(out.error.message, /definitionFileMaxBytes/);
});

for (const [fields, expected] of [
  ["harness: claude\nagents: [generalist]\ntools: []", []],
  ["harness: claude\nagents: [generalist]\nexcludeTools: [delegate_agent]", []],
  ["harness: claude\nagents: [generalist]\ntools: [read]", ["generalist"]],
  ["agents: [generalist]\ntools: []", []], // one rule for both harnesses (#501)
] as const) {
  test(`the agents a child is launched to start: ${fields.replaceAll("\n", ", ")}`, async (t) => {
    const c = await child(t, ["lead"]);
    c.global("lead", fields);
    const out = await c.delegate("lead");
    assert.ok(out.ok, out.ok ? "" : out.error.message);
    assert.deepEqual(c.store.readBootstrap(c.launched[0] as never)!.allowedDefinitions, expected);
  });
}

for (const [said, flag] of [
  ["1", "--approve"],
  ["0", "--no-approve"],
  [undefined, "--no-approve"],
] as const) {
  test(`a Claude child whose owner said ${said ?? "nothing"} about the project starts pi with ${flag}`, async (t) => {
    const c = await child(
      t,
      ["generalist"],
      said === undefined ? {} : { PELEGATE_PROJECT_TRUSTED: said },
    );
    assert.ok((await c.delegate("generalist")).ok);
    const flags = c.argvs[0]!.filter((a) => a === "--approve" || a === "--no-approve");
    assert.deepEqual(flags, [flag]);
  });
}

test("list_agents does not say to start an agent where none can be started", async (t) => {
  const c = await child(t, []);
  const inspection = { listAgents: async () => ({ ok: true, value: await c.listing() }) };
  const out = await listAgents.execute(
    {},
    { services: { inspection }, clock: c.w.clock } as never,
    new AbortController().signal,
  );
  assert.match(out.text, /You own no agents\./);
  assert.doesNotMatch(out.text, /delegate_agent/);
});
