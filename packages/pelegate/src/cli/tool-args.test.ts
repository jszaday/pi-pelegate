import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "./args.ts";
import { COMMANDS } from "./commands.ts";
import { renderHelp } from "./help.ts";

test("`tool` is a listed command with its page, environment and exit codes", () => {
  const spec = COMMANDS.find((c) => c.key === "tool")!;
  assert.ok(spec && spec.hidden !== true);
  const overview = renderHelp([])!;
  assert.match(overview, /^ {2}tool \[<name>\] /m);
  assert.match(overview, /PELEGATE_TOOL_SOCKET/);
  const page = renderHelp(["tool"])!;
  assert.match(page, /--json -/);
  assert.match(page, /\b1\b.*tool reported an error/);
});

test("`tool` parses a bare listing, and a name with `--json -` in either order", () => {
  const ok = (argv: string[]) => {
    const parsed = parseArgs(argv);
    assert.ok(parsed.ok, argv.join(" "));
    return parsed.ok ? parsed.args.command : undefined;
  };
  assert.deepEqual(ok(["tool"]), { name: "tool", json: false });
  assert.deepEqual(ok(["tool", "delegate_agent", "--json", "-"]), {
    name: "tool",
    tool: "delegate_agent",
    json: true,
  });
  assert.deepEqual(ok(["tool", "--json", "-", "list_agents"]), {
    name: "tool",
    tool: "list_agents",
    json: true,
  });
});

test("`tool` rejects a misuse with cause and action", () => {
  for (const [argv, cause] of [
    [["tool", "a"], /needs its arguments as JSON on stdin/],
    [["tool", "--json", "-"], /needs a tool name/],
    [["tool", "a", "b", "--json", "-"], /takes one tool name/],
    [["tool", "a", "--json", "{}"], /reads stdin only/],
    [["tool", "a", "--json"], /needs a value/],
    [["tool", "a", "--text"], /no --text mode/],
  ] as const) {
    const parsed = parseArgs([...argv]);
    assert.ok(!parsed.ok && !parsed.help, argv.join(" "));
    if (!parsed.ok) {
      assert.match(parsed.message, cause);
      assert.match(parsed.message, /Action: /);
    }
  }
});
