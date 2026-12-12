import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { CommandContext, CommandDef } from "@jszaday/pelegate/ports/tool";
import { registerAll, type PiCommandHost } from "./pi-commands.ts";

type Options = Omit<RegisteredCommand, "name" | "sourceInfo">;

class FakePi implements PiCommandHost {
  commands = new Map<string, Options>();
  registerCommand(name: string, options: Options): void {
    this.commands.set(name, options);
  }
}

const fakeCtx = () => {
  const notices: Array<[string, string | undefined]> = [];
  const ctx = {
    signal: undefined,
    ui: { notify: (text: string, level?: string) => notices.push([text, level]) },
  } as unknown as ExtensionCommandContext;
  return { ctx, notices };
};

const command = (name: string, extra: Partial<CommandDef> = {}): CommandDef => ({
  name,
  description: `${name} command`,
  run: async (args) => ({ text: `${name}:${args}`, level: "info" }),
  ...extra,
});

const makeCtx = () => ({}) as CommandContext;

test("registers commands and shows results at their level", async () => {
  const pi = new FakePi();
  const names = registerAll(
    pi,
    [
      command("pelegate"),
      command("pelegate-settings", {
        run: async () => ({ text: "2 issues", level: "warning" }),
      }),
    ],
    makeCtx,
  );
  assert.deepEqual(names, ["pelegate", "pelegate-settings"]);
  assert.equal(pi.commands.get("pelegate")!.description, "pelegate command");

  const { ctx, notices } = fakeCtx();
  await pi.commands.get("pelegate")!.handler("status", ctx);
  await pi.commands.get("pelegate-settings")!.handler("", ctx);
  assert.deepEqual(notices, [
    ["pelegate:status", "info"],
    ["2 issues", "warning"],
  ]);
});

test("a thrown error is shown as an error notice naming the command", async () => {
  const pi = new FakePi();
  registerAll(pi, [command("pelegate")], () => {
    throw new Error("pelegate is not started in this session; run /reload");
  });
  const { ctx, notices } = fakeCtx();
  await pi.commands.get("pelegate")!.handler("", ctx);
  assert.deepEqual(notices, [
    ["/pelegate failed: pelegate is not started in this session; run /reload", "error"],
  ]);
});

test("completions are passed through; commands without them register none", async () => {
  const pi = new FakePi();
  registerAll(
    pi,
    [
      command("pelegate", {
        complete: (prefix) =>
          prefix === "x" ? null : [{ value: "status", label: "status", description: "show" }],
      }),
      command("plain"),
    ],
    makeCtx,
  );
  const complete = pi.commands.get("pelegate")!.getArgumentCompletions!;
  assert.deepEqual(await complete("s"), [
    { value: "status", label: "status", description: "show" },
  ]);
  assert.equal(await complete("x"), null);
  assert.equal(pi.commands.get("plain")!.getArgumentCompletions, undefined);
});

test("duplicate command names are refused", () => {
  const pi = new FakePi();
  assert.throws(
    () => registerAll(pi, [command("a"), command("a")], makeCtx),
    /"\/a" appears twice/,
  );
  assert.equal(pi.commands.size, 0);
});
