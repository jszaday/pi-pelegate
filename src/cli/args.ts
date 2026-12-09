// Pure argument parsing for the pelegate CLI. No I/O; the result is a command or a usage error
// that states the cause and the action.

export type OutputMode = "json" | "text";

export type Command =
  | { name: "whoami" }
  | { name: "peers" }
  | { name: "message"; peer: string; text: string }
  | { name: "watch"; timeoutMs: number }
  | { name: "mcp" };

export interface ParsedArgs {
  command: Command;
  output: OutputMode;
}

export type ParseResult =
  | { ok: true; args: ParsedArgs }
  | { ok: false; help: boolean; message: string };

/** How long `watch` waits for a message when `--timeout-ms` is absent. */
export const DEFAULT_WATCH_TIMEOUT_MS = 30 * 60_000; // pelegate-protocol: CLI default, not a setting

export const USAGE = [
  "usage: pelegate [--text] <command>",
  "  whoami                       this session's peer id, name and terminal",
  "  peers                        list the other live peer sessions",
  "  message <peer> <text...>     send a message to a peer (session id or unique name)",
  "  watch [--timeout-ms N]       label this terminal as a peer, print the first message, exit",
  "  mcp                          serve whoami, list_peers and message_peer as an MCP server on stdio",
  "--text prints human-readable output instead of JSON. Put it first, or right after `message`.",
  "exit codes: 0 ok, 2 service failure, 3 watch timed out, 64 usage or configuration error",
].join("\n");

const usage = (message: string): ParseResult => ({ ok: false, help: false, message });

const SUBCOMMANDS = ["whoami", "peers", "message", "watch", "mcp"];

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
      let timeoutMs = DEFAULT_WATCH_TIMEOUT_MS;
      for (let i = 0; i < tail.length; i++) {
        const arg = tail[i];
        if (arg === "--text") output = "text";
        else if (arg === "--timeout-ms") {
          const raw = tail[++i];
          if (raw === undefined || !/^[1-9][0-9]*$/.test(raw))
            return usage(
              `\`--timeout-ms\` needs a positive whole number of milliseconds, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}. Action: pass e.g. \`--timeout-ms 60000\`.`,
            );
          timeoutMs = Number(raw); // pelegate-protocol: validated by the pattern above
        } else
          return usage(
            `Unknown \`watch\` argument ${JSON.stringify(arg)}. Action: use only \`--timeout-ms N\` and \`--text\`.`,
          );
      }
      return { ok: true, args: { command: { name: "watch", timeoutMs }, output } };
    }
    default:
      return usage(
        `Unknown command ${JSON.stringify(head)}. Action: use one of ${SUBCOMMANDS.join(", ")}.\n${USAGE}`,
      );
  }
}
