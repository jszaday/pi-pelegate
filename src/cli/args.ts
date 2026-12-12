// Pure argument parsing for the pelegate CLI. No I/O; the result is a command or a usage error
// that states the cause and the action.

export type OutputMode = "json" | "text";

export type Command =
  | { name: "whoami" }
  | { name: "peers" }
  | { name: "message"; peer: string; text: string }
  | { name: "watch"; timeoutMs: number }
  | { name: "mcp" }
  | { name: "hook"; action: "settings" }
  | { name: "hook"; action: "mcp-config" }
  | { name: "hook"; action: "stop" }
  | { name: "hook"; action: "rewake"; timeoutMs: number };

export interface ParsedArgs {
  command: Command;
  output: OutputMode;
}

export type ParseResult =
  | { ok: true; args: ParsedArgs }
  | { ok: false; help: boolean; message: string };

/** How long `hook rewake` waits: under the 3600 s hook timeout `hook settings` prints. */
export const DEFAULT_REWAKE_TIMEOUT_MS = 55 * 60_000; // pelegate-protocol: CLI default, not a setting

/** How long `watch` waits for a message when `--timeout-ms` is absent. */
export const DEFAULT_WATCH_TIMEOUT_MS = 30 * 60_000; // pelegate-protocol: CLI default, not a setting

export const USAGE = [
  "usage: pelegate [--text] <command>",
  "  whoami                       this session's peer id, name and terminal",
  "  peers                        list the other live peer sessions",
  "  message <peer> <text...>     send a message to a peer (session id or unique name)",
  "  watch [--timeout-ms N]       label this terminal as a peer, print the first message, exit",
  "  mcp                          serve pelegate's tools as an MCP server on stdio (owner tools too, outside a delegated child)",
  "  hook rewake [--timeout-ms N] run by a Claude Code asyncRewake hook: wait for a message, exit 2 with it on stderr",
  "  hook settings                print a Claude Code settings JSON that registers the rewake hook",
  "  hook mcp-config              print the Claude Code MCP config (mcpServers) that serves pelegate's tools",
  "  hook stop                    run by a Claude Code Stop hook: in a delegated child, record the finished turn for the owner; else a no-op",
  "--text prints human-readable output instead of JSON. Put it first, or right after `message`.",
  "exit codes: 0 ok, 2 service failure, 3 watch timed out, 64 usage or configuration error",
].join("\n");

const usage = (message: string): ParseResult => ({ ok: false, help: false, message });

const SUBCOMMANDS = ["whoami", "peers", "message", "watch", "mcp", "hook"];

export function parseArgs(argv: readonly string[]): ParseResult {
  const [first, ...rest] = argv;
  let output: OutputMode = "json";
  let head = first;
  let tail = rest;
  if (head === "--text") {
    output = "text";
    [head, ...tail] = rest;
  }
  if (head === "--help" || head === "-h") return { ok: false, help: true, message: USAGE };
  if (head === undefined)
    return usage(`No command given. Action: run one of ${SUBCOMMANDS.join(", ")}.\n${USAGE}`);
  switch (head) {
    case "whoami":
    case "peers": {
      if (tail.includes("--text")) output = "text";
      const extra = tail.filter((a) => a !== "--text");
      if (extra.length > 0)
        return usage(
          `\`${head}\` takes no arguments, got ${JSON.stringify(extra.join(" "))}. Action: remove them.`,
        );
      return { ok: true, args: { command: { name: head }, output } };
    }
    case "message": {
      let positional = tail;
      if (positional[0] === "--text") {
        output = "text";
        positional = positional.slice(1);
      }
      if (positional[0] === "--") positional = positional.slice(1);
      const [peer, ...words] = positional;
      const text = words.join(" ");
      if (peer === undefined || text.trim() === "")
        return usage(
          "`message` needs a peer and a text. Action: run `pelegate message <peer> <text...>`; find the peer with `pelegate peers`.",
        );
      return { ok: true, args: { command: { name: "message", peer, text }, output } };
    }
    case "mcp":
      // stdout is the protocol channel, so there is no output mode to select.
      if (output === "text" || tail.length > 0)
        return usage(
          `\`mcp\` takes no arguments or options, got ${JSON.stringify([...(output === "text" ? ["--text"] : []), ...tail].join(" "))}. Action: run plain \`pelegate mcp\`.`,
        );
      return { ok: true, args: { command: { name: "mcp" }, output } };
    case "watch": {
      const opts = timeoutOptions("watch", tail, DEFAULT_WATCH_TIMEOUT_MS, true);
      if (!opts.ok) return opts.result;
      if (opts.text) output = "text";
      return { ok: true, args: { command: { name: "watch", timeoutMs: opts.timeoutMs }, output } };
    }
    case "hook": {
      const [action, ...flags] = tail;
      if (action === "settings" || action === "stop" || action === "mcp-config") {
        // The output is a settings file (or nothing, for stop), so there is no output mode to select.
        if (output === "text" || flags.length > 0)
          return usage(
            `\`hook ${action}\` takes no arguments or options, got ${JSON.stringify([...(output === "text" ? ["--text"] : []), ...flags].join(" "))}. Action: run plain \`pelegate hook ${action}\`.`,
          );
        return { ok: true, args: { command: { name: "hook", action }, output } };
      }
      if (action === "rewake") {
        // stderr carries the envelope for Claude Code, so there is no output mode to select.
        const opts = timeoutOptions("hook rewake", flags, DEFAULT_REWAKE_TIMEOUT_MS, false);
        if (!opts.ok) return opts.result;
        return {
          ok: true,
          args: { command: { name: "hook", action, timeoutMs: opts.timeoutMs }, output },
        };
      }
      return usage(
        `\`hook\` needs an action, got ${action === undefined ? "nothing" : JSON.stringify(action)}. Action: run \`pelegate hook rewake\`, \`pelegate hook stop\`, \`pelegate hook settings\` or \`pelegate hook mcp-config\`.`,
      );
    }
    default:
      return usage(
        `Unknown command ${JSON.stringify(head)}. Action: use one of ${SUBCOMMANDS.join(", ")}.\n${USAGE}`,
      );
  }
}

type TimeoutOptions =
  | { ok: true; timeoutMs: number; text: boolean }
  | { ok: false; result: ParseResult };

/** The `--timeout-ms N` (and, where allowed, `--text`) options shared by `watch` and `hook rewake`. */
function timeoutOptions(
  command: string,
  args: readonly string[],
  fallbackMs: number,
  allowText: boolean,
): TimeoutOptions {
  let timeoutMs = fallbackMs;
  let text = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--text" && allowText) text = true;
    else if (arg === "--timeout-ms") {
      const raw = args[++i];
      if (raw === undefined || !/^[1-9][0-9]*$/.test(raw))
        return {
          ok: false,
          result: usage(
            `\`--timeout-ms\` needs a positive whole number of milliseconds, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}. Action: pass e.g. \`--timeout-ms 60000\`.`,
          ),
        };
      timeoutMs = Number(raw); // pelegate-protocol: validated by the pattern above
    } else
      return {
        ok: false,
        result: usage(
          `Unknown \`${command}\` argument ${JSON.stringify(arg)}. Action: use only \`--timeout-ms N\`${allowText ? " and `--text`" : ""}.`,
        ),
      };
  }
  return { ok: true, timeoutMs, text };
}
