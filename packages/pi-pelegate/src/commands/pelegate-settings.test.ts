import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { registerAll, type PiCommandHost } from "../adapters/pi-commands.ts";
import type { CommandContext } from "@jszaday/pelegate/ports/tool";
import { resolveSettings, type Resolved } from "@jszaday/pelegate/settings/resolve";
import { pelegateSettingsCommand } from "./pelegate-settings.ts";

type Options = Omit<RegisteredCommand, "name" | "sourceInfo">;

class FakePi implements PiCommandHost {
  commands = new Map<string, Options>();
  registerCommand(name: string, options: Options): void {
    this.commands.set(name, options);
  }
}

const GLOBAL_FILE = "/fixture/global.json";

/** Registers the command through the real adapter and returns a caller of its handler. */
function setup(resolved: Resolved) {
  const pi = new FakePi();
  registerAll(
    pi,
    [pelegateSettingsCommand],
    () => ({ settings: resolved.settings, resolved }) as CommandContext,
  );
  const notices: Array<[string, string | undefined]> = [];
  const ctx = {
    signal: undefined,
    ui: {
      notify: (text: string, level?: string) => notices.push([text, level]),
    },
  } as unknown as ExtensionCommandContext;
  const cmd = pi.commands.get("pelegate-settings")!;
  return {
    cmd,
    run: async (args: string) => {
      notices.length = 0;
      await cmd.handler(args, ctx);
      return notices[0]!;
    },
  };
}

const defaults = () => resolveSettings({}, undefined, true);
const overridden = () =>
  resolveSettings({ delegation: { maxAgentDepth: 2 } }, undefined, true, {
    global: GLOBAL_FILE,
  });
const withIssue = () =>
  resolveSettings({ delegation: { maxAgentDepth: "deep" } }, undefined, true, {
    global: GLOBAL_FILE,
  });

test("defaults: every key listed with source default at info level", async () => {
  const [text, level] = await setup(defaults()).run("");
  assert.equal(level, "info");
  assert.match(text, /^hc\.socketPath = ""  \(default\)$/m);
  assert.match(text, /^ui\.statusWidgetMaxRows = 8  \(default\)$/m);
  assert.doesNotMatch(text, /global file|project file/);
});

test("a global-file override shows its value and source", async () => {
  const [text, level] = await setup(overridden()).run("");
  assert.equal(level, "info");
  assert.match(text, /^delegation\.maxAgentDepth = 2  \(global file\)$/m);
  assert.match(text, /^delegation\.maxConcurrentChildren = \d+  \(default\)$/m);
  // negative control: the same line is absent when nothing is overridden
  const [plain] = await setup(defaults()).run("");
  assert.doesNotMatch(plain, /\(global file\)/);
});

test("an invalid value is reported as an issue at warning level", async () => {
  const [text, level] = await setup(withIssue()).run("");
  assert.equal(level, "warning");
  assert.match(text, /Settings issues:/);
  assert.match(text, /- delegation\.maxAgentDepth \(global\): .*"deep".*invalid/);
  assert.ok(text.includes(GLOBAL_FILE));
  // the invalid value fell back, so the row shows the default
  assert.match(text, /^delegation\.maxAgentDepth = \d+  \(default\)$/m);
  // negative control: no issue section without an invalid value
  const [clean, cleanLevel] = await setup(overridden()).run("");
  assert.equal(cleanLevel, "info");
  assert.doesNotMatch(clean, /Settings issues:/);
});

test("a key prefix filters rows and issues", async () => {
  const s = setup(withIssue());
  const [text] = await s.run("hc");
  const keys = text.split("\n").filter((l) => l.endsWith(")") && !l.startsWith("- "));
  assert.ok(keys.length > 0);
  assert.ok(keys.every((l) => l.startsWith("hc.")));
  assert.doesNotMatch(text, /delegation\./);
  assert.doesNotMatch(text, /Settings issues:/);
  const [delegation, level] = await s.run("delegation");
  assert.ok(
    delegation
      .split("\n")
      .filter((l) => l.endsWith(")") && !l.startsWith("- "))
      .every((l) => l.startsWith("delegation.")),
  );
  assert.equal(level, "warning");
  assert.match(delegation, /Settings issues:/);
  // negative control: unfiltered output does contain other sections
  const [all] = await s.run("");
  assert.match(all, /^hc\./m);
  assert.match(all, /^delegation\./m);
});

test("an unknown prefix says so and lists the sections", async () => {
  const [text, level] = await setup(defaults()).run("nosuch");
  assert.equal(level, "warning");
  assert.match(text, /No setting key starts with "nosuch"/);
  assert.match(text, /sections: .*\bhc\b.*\bdelegation\b.*\bui\b/);
  // negative control: a valid prefix does not produce that message
  const [ok] = await setup(defaults()).run("ui");
  assert.doesNotMatch(ok, /No setting key/);
});

test("completion offers section names and null when none match", async () => {
  const { cmd } = setup(defaults());
  const all = (await cmd.getArgumentCompletions!("")) as Array<{
    value: string;
  }>;
  assert.ok(all.some((c) => c.value === "delegation"));
  const hc = (await cmd.getArgumentCompletions!("h")) as Array<{
    value: string;
  }>;
  assert.ok(hc.every((c) => c.value.startsWith("h")));
  assert.ok(!hc.some((c) => c.value === "ui"));
  assert.equal(await cmd.getArgumentCompletions!("zzz"), null);
});
