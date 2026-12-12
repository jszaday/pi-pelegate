import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { registerAll, type PiCommandHost } from "../adapters/pi-commands.ts";
import type { HcEndpoint } from "@jszaday/pelegate/ports/hc";
import type { AgentView, AgentViewRow, AgentViewSnapshot } from "@jszaday/pelegate/ports/services";
import type { CommandContext } from "@jszaday/pelegate/ports/tool";
import { resolveSettings } from "@jszaday/pelegate/settings/resolve";
import { pelegateCommand } from "./pelegate.ts";

type Options = Omit<RegisteredCommand, "name" | "sourceInfo">;

class FakePi implements PiCommandHost {
  commands = new Map<string, Options>();
  registerCommand(name: string, options: Options): void {
    this.commands.set(name, options);
  }
}

const endpoint: HcEndpoint = { socketPath: "/run/hc.sock", source: "setting" };

const row = (label: string, extra: Partial<AgentViewRow> = {}): AgentViewRow => ({
  label,
  state: "working",
  definition: "scout",
  ...extra,
});

async function run(
  snapshot: Partial<AgentViewSnapshot>,
  opts: { endpoint?: HcEndpoint | undefined; taskMaxChars?: number } = { endpoint },
): Promise<[string, string | undefined]> {
  const globalRaw =
    opts.taskMaxChars === undefined ? {} : { ui: { taskMaxChars: opts.taskMaxChars } };
  const resolved = resolveSettings(globalRaw, undefined, true);
  const view: AgentView = {
    snapshot: () => ({
      agents: [],
      stale: false,
      unavailable: false,
      ...snapshot,
    }),
    localActivity: () => "idle",
    onChange: () => () => {},
  };
  const pi = new FakePi();
  registerAll(
    pi,
    [pelegateCommand],
    () =>
      ({
        settings: resolved.settings,
        resolved,
        view,
        ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      }) as CommandContext,
  );
  const notices: Array<[string, string | undefined]> = [];
  const ctx = {
    signal: undefined,
    ui: {
      notify: (text: string, level?: string) => notices.push([text, level]),
    },
  } as unknown as ExtensionCommandContext;
  await pi.commands.get("pelegate")!.handler("", ctx);
  return notices[0]!;
}

test("lists one line per agent and an attach hint per terminal id", async () => {
  const [text, level] = await run({
    agents: [
      row("alpha", {
        terminalId: "t-7",
        task: "fix the\n  parser",
        state: "blocked",
      }),
      row("beta", { definition: "worker" }),
    ],
  });
  assert.equal(level, "info");
  assert.match(text, /^alpha  blocked  scout  fix the parser  t-7$/m);
  assert.match(text, /^beta  working  worker  no task  no terminal$/m);
  assert.match(text, /^hc attach t-7  \(alpha\)$/m);
  // negative control: the agent without a terminal id gets no attach hint
  assert.doesNotMatch(text, /hc attach .*beta/);
  assert.equal(text.match(/hc attach/g)!.length, 1);
});

// The task column of the first line: `label  state  definition  task  terminal`.
const taskColumn = (text: string): string => text.split("\n")[0]!.split("  ")[3]!;

test("long task is cut to ui.taskMaxChars characters, ending with an ellipsis", async () => {
  const max = resolveSettings({}, undefined, true).settings.ui.taskMaxChars;
  const task = "w".repeat(max + 1);
  const [text] = await run({ agents: [row("alpha", { task })] });
  const cut = taskColumn(text);
  assert.equal(cut, `${"w".repeat(max - 1)}…`);
  assert.equal([...cut].length, max);
  // negative control: a short task is not cut and gets no ellipsis
  const [short] = await run({ agents: [row("alpha", { task: "short" })] });
  assert.equal(taskColumn(short), "short");
});

test("a changed ui.taskMaxChars changes the cut", async () => {
  const max = resolveSettings({}, undefined, true).settings.ui.taskMaxChars;
  const smaller = max - 1;
  const task = "w".repeat(max + 1);
  const [text] = await run(
    { agents: [row("alpha", { task })] },
    { endpoint, taskMaxChars: smaller },
  );
  assert.equal(taskColumn(text), `${"w".repeat(smaller - 1)}…`);
  // negative control: the default-width cut differs from the narrower one
  assert.notEqual(taskColumn(text), `${"w".repeat(max - 1)}…`);
});

test("no terminal ids means no attach section", async () => {
  const [text] = await run({ agents: [row("solo")] });
  assert.doesNotMatch(text, /hc attach|Attach:/);
});

test("empty list says there are no agents and how to start one", async () => {
  const [text, level] = await run({});
  assert.equal(level, "info");
  assert.match(text, /No agents\. .*delegate_agent/);
  // negative control: with agents the empty message is absent
  const [withAgent] = await run({ agents: [row("a")] });
  assert.doesNotMatch(withAgent, /No agents/);
});

test("hidden finished agents are counted with how to show them", async () => {
  const [text, level] = await run({ hiddenFinished: 3 });
  assert.equal(level, "info");
  assert.match(text, /No unfinished agents\./);
  assert.match(text, /3 finished agents hidden\. Set ui\.showFinishedAgents/);
  assert.doesNotMatch(text, /delegate_agent tool/);
  const [one] = await run({ agents: [row("a")], hiddenFinished: 1 });
  assert.match(one, /1 finished agent hidden\./);
  // negative control: nothing hidden, no count
  const [none] = await run({ agents: [row("a")] });
  assert.doesNotMatch(none, /hidden/);
});

test("unavailable warns with cause and action", async () => {
  const [text, level] = await run({
    unavailable: true,
    agents: [row("a", { terminalId: "t-1" })],
  });
  assert.equal(level, "warning");
  assert.match(text, /could not be read/);
  assert.match(text, /hc server start/);
  assert.match(text, /hc attach t-1/);
  // negative control: available snapshot stays info without the warning
  const [ok, okLevel] = await run({ agents: [row("a")] });
  assert.equal(okLevel, "info");
  assert.doesNotMatch(ok, /could not be read/);
});

test("unresolved endpoint warns and points at /pelegate-settings", async () => {
  const [text, level] = await run({ agents: [row("a")] }, { endpoint: undefined });
  assert.equal(level, "warning");
  assert.match(text, /hc could not be resolved/);
  assert.match(text, /\/pelegate-settings hc/);
  assert.match(text, /hc\.socketPath/);
  // negative control: a resolved endpoint has no such note
  const [ok] = await run({ agents: [row("a")] });
  assert.doesNotMatch(ok, /could not be resolved/);
});
