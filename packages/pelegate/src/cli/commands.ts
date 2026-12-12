// The CLI's command table: the single source for the parser (args.ts), the help text and the
// generated command reference in docs/cli.md (help.ts, `npm run docs:cli`). Adding a command means
// adding a `CommandKey`, a `Command` variant and one entry here; the types fail to compile
// otherwise, and commands.test.ts checks that every entry is complete. Pure: no I/O.

import type { Command } from "./args.ts";
import { EXIT_OK, EXIT_SERVICE, EXIT_TIMEOUT, EXIT_TOOL_ERROR, EXIT_USAGE } from "./run.ts";

const MS_PER_MINUTE = 60_000; // pelegate-protocol: unit conversion

/** How long `hook rewake` waits: under the 3600 s hook timeout `hook settings` prints. */
export const DEFAULT_REWAKE_TIMEOUT_MS = 55 * MS_PER_MINUTE; // pelegate-protocol: CLI default, not a setting

/** How long `watch` waits for a message when `--timeout-ms` is absent. */
export const DEFAULT_WATCH_TIMEOUT_MS = 30 * MS_PER_MINUTE; // pelegate-protocol: CLI default, not a setting

export type CommandKey =
  | "whoami"
  | "peers"
  | "message"
  | "watch"
  | "mcp"
  | "tool"
  | "freehand"
  | "hook settings"
  | "hook mcp-config"
  | "hook rewake"
  | "hook stop"
  | "version"
  | "help";

/** The key of a parsed command; exhaustive, so a new `Command` variant must name its key here. */
export function keyOf(command: Command): CommandKey {
  switch (command.name) {
    case "whoami":
    case "peers":
    case "message":
    case "watch":
    case "mcp":
    case "tool":
    case "freehand":
      return command.name;
    case "hook":
      return `hook ${command.action}`;
  }
}

/** Where a command is listed in `pelegate --help`. */
export type Group = "peer" | "claude" | "freehand" | "other";

/** An environment variable the CLI reads, described once and referenced by name from the entries. */
export const ENV_VARS = {
  PELEGATE_CLI_SESSION_ID:
    "Session id, which is the peer id others address. Else CLAUDE_CODE_SESSION_ID.",
  CLAUDE_CODE_SESSION_ID:
    "Session id Claude Code sets; used when PELEGATE_CLI_SESSION_ID is unset.",
  PELEGATE_CLI_NAME: "Display name (default: <host>-<terminal id>).",
  PELEGATE_DATA_DIR:
    "Root of mailboxes, peer inboxes, evidence and locks (default: <agent dir>/pelegate).",
  PI_CODING_AGENT_DIR:
    "Agent directory that holds settings.json and the default data root (default: ~/.pi/agent).",
  PELEGATE_CLI_DEBUG: "Set to 1 to print debug logs to stderr.",
  PELEGATE_CLI_PROJECT_TRUSTED: "Set to 1 to load project settings and definitions.",
  PELEGATE_TOOL_SOCKET:
    "Set by an owner's launcher in its shell: the Unix socket `tool` talks to (the owner runtime serves its tools there).",
  PELEGATE_TOOL_TOKEN:
    "Set by an owner's launcher in its shell: the per-start token `tool` presents to the owner. Never print it.",
  FREEHAND_HOME: "FreeHand's home (default ~/.freehand): its config, sessions and AGENTS.md.",
  HC_TERMINAL_ID: "Set by hc: the terminal this process runs in.",
  HC_TERMINAL_SOCKET: "Set by hc: the socket of the core this terminal belongs to.",
} as const;
export type EnvName = keyof typeof ENV_VARS;

/** The exit codes, described once; entries list the subset each can return. */
export const EXIT_MEANINGS = {
  [EXIT_OK]: "success",
  [EXIT_TOOL_ERROR]: "a tool reported an error (`tool`)",
  [EXIT_SERVICE]: "service failure",
  [EXIT_TIMEOUT]: "watch timed out",
  [EXIT_USAGE]: "usage or configuration error",
} as const;

/** One `--name [VALUE]` option of a command. */
export interface FlagSpec {
  long: string;
  /** Placeholder for the value, e.g. `N`; the value must be a positive whole number unless `anyValue`. */
  value?: string;
  /** The value is taken as given (the command validates it), not as a whole number. */
  anyValue?: true;
  /** A switch takes no value; the parser records it as "1" when present. */
  switch?: true;
  summary: string;
}

/** What the generic tokenizer found for one command; `build` turns it into a `Command`. */
export interface ParsedInput {
  /** Values of the command's own flags, by long name. */
  flags: ReadonlyMap<string, string>;
  positionals: readonly string[];
}

export type Built = { command: Command } | { error: string };

export interface CommandSpec {
  key: CommandKey;
  /** Words that select the command: `["hook", "rewake"]`. */
  path: readonly string[];
  /** Positional arguments in usage lines: `<peer> <text...>`; empty when none. */
  args: string;
  summary: string;
  /** Prose for the command's page; the renderers wrap it. */
  description: string;
  group: Group;
  /** Listed under the experimental Claude Code integration. */
  experimental?: boolean;
  /** Not in the top-level list; still has a page and a section in docs/cli.md. */
  hidden?: boolean;
  flags: readonly FlagSpec[];
  /** Accepts `--text`; when false, `noTextReason` says why for the error and the page. */
  text: boolean;
  noTextReason?: string;
  /** Flags are recognised only before the first positional; everything after is the command's text. */
  flagsEndAtPositional?: boolean;
  examples: readonly string[];
  exitCodes: Readonly<Partial<Record<keyof typeof EXIT_MEANINGS, string>>>;
  env: readonly EnvName[];
  /** Absent for `help` and `version`, which the parser answers itself. */
  build?(input: ParsedInput): Built;
}

const TIMEOUT_FLAG = (defaultMs: number): FlagSpec => ({
  long: "--timeout-ms",
  value: "N",
  summary: `Wait at most N milliseconds (default ${defaultMs}, ${defaultMs / MS_PER_MINUTE} minutes).`,
});

const PEER_ENV = [
  "PELEGATE_CLI_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "PELEGATE_CLI_NAME",
  "PELEGATE_DATA_DIR",
  "PI_CODING_AGENT_DIR",
  "PELEGATE_CLI_DEBUG",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
] as const satisfies readonly EnvName[];

const timeoutMs = (input: ParsedInput, fallback: number): number => {
  const raw = input.flags.get("--timeout-ms");
  return raw === undefined ? fallback : Number(raw);
};

/** The table, keyed so a missing entry fails to compile. */
const SPECS = {
  whoami: {
    key: "whoami",
    path: ["whoami"],
    args: "",
    summary: "Show this session's peer id, name, terminal and paths",
    description:
      "Show this session's peer id, name, terminal, working directory, agent directory and hc socket. Needs no hc connection.",
    group: "peer",
    flags: [],
    text: true,
    examples: ["pelegate --text whoami"],
    exitCodes: {
      [EXIT_OK]: "printed",
      [EXIT_USAGE]: "no session id (set PELEGATE_CLI_SESSION_ID)",
    },
    env: PEER_ENV,
    build: () => ({ command: { name: "whoami" } }),
  },
  peers: {
    key: "peers",
    path: ["peers"],
    args: "",
    summary: "List the other live peer sessions",
    description: "List the other live peer sessions in this hc core: id, name, terminal and cwd.",
    group: "peer",
    flags: [],
    text: true,
    examples: ["pelegate peers --text"],
    exitCodes: {
      [EXIT_OK]: "listed",
      [EXIT_SERVICE]: "service failure, for example peers_unavailable outside an hc terminal",
      [EXIT_USAGE]: "usage or configuration error",
    },
    env: PEER_ENV,
    build: () => ({ command: { name: "peers" } }),
  },
  message: {
    key: "message",
    path: ["message"],
    args: "<peer> <text...>",
    summary: "Send a message to a peer (session id or unique name)",
    description:
      "Send <text> to <peer>, given by session id or unique name. The words after the peer are joined with single spaces and are never read as options; use `--` before the peer to pass a peer or text that starts with a dash. Delivery is to the peer's inbox: the peer sees it when it next checks or wakes.",
    group: "peer",
    flags: [],
    text: true,
    flagsEndAtPositional: true,
    examples: ['pelegate message reviewer "tests pass, please look at the diff"'],
    exitCodes: {
      [EXIT_OK]: "delivered to the peer's inbox",
      [EXIT_SERVICE]: "refused: unknown or ambiguous peer, peers disabled, or a service failure",
      [EXIT_USAGE]: "missing peer or text",
    },
    env: PEER_ENV,
    build: ({ positionals }) => {
      const [peer, ...words] = positionals;
      const text = words.join(" ");
      if (peer === undefined || text.trim() === "")
        return {
          error:
            "`message` needs a peer and a text. Action: run `pelegate message <peer> <text...>`; find the peer with `pelegate peers`.",
        };
      return { command: { name: "message", peer, text } };
    },
  },
  watch: {
    key: "watch",
    path: ["watch"],
    args: "",
    summary: "Wait for one message to this terminal, print it, exit",
    description:
      "Label this terminal as a peer, print the first message delivered to it, remove the label and exit. Further messages stay in the inbox for the next watch. Status lines go to stderr. JSON mode prints {kind, from, content, details}; --text prints the envelope text alone.",
    group: "peer",
    flags: [TIMEOUT_FLAG(DEFAULT_WATCH_TIMEOUT_MS)],
    text: true,
    examples: ["pelegate watch --timeout-ms 60000"],
    exitCodes: {
      [EXIT_OK]: "a message was printed",
      [EXIT_SERVICE]: "service failure",
      [EXIT_TIMEOUT]: "timed out",
      [EXIT_USAGE]: "usage or configuration error",
    },
    env: PEER_ENV,
    build: (input) => ({
      command: { name: "watch", timeoutMs: timeoutMs(input, DEFAULT_WATCH_TIMEOUT_MS) },
    }),
  },
  mcp: {
    key: "mcp",
    path: ["mcp"],
    args: "",
    summary: "Serve pelegate's tools to Claude Code over MCP (stdio)",
    description:
      "Serve pelegate's tools as an MCP server (newline-delimited JSON-RPC on stdio) for Claude Code. Outside a delegated child it serves the owner tools (delegate_agent and the rest) plus whoami, list_peers and message_peer; inside one (PELEGATE_CHILD set) it serves the child tools. Takes no options.",
    group: "claude",
    experimental: true,
    flags: [],
    text: false,
    noTextReason: "stdout is the protocol channel",
    examples: ["claude mcp add pelegate -- pelegate mcp"],
    exitCodes: {
      [EXIT_OK]: "stdin closed, or SIGTERM or SIGINT",
      [EXIT_USAGE]: "bad configuration",
    },
    env: [...PEER_ENV, "PELEGATE_CLI_PROJECT_TRUSTED"],
    build: () => ({ command: { name: "mcp" } }),
  },
  tool: {
    key: "tool",
    path: ["tool"],
    args: "[<name>]",
    summary: "Call an owner tool from a shell, arguments as JSON on stdin (experimental)",
    description:
      "Call one of the owner tools (delegate_agent, list_agents, steer_agent and the rest) from a shell, for a host that has bash but no MCP. The tool's arguments are one JSON object on stdin, which `--json -` names; empty stdin means {}. The call goes over a Unix socket (mode 0600, under the data root) to the long-lived owner runtime that serves it, found through PELEGATE_TOOL_SOCKET and authenticated with PELEGATE_TOOL_TOKEN, both of which the owner's launcher puts in its shell. The tool's text result is printed on stdout; a tool error is printed on stderr and exits 1. With no name, print the names of the served tools. A call is never retried: it may have taken effect. Experimental: only owner launchers for hosts without MCP serve a socket.",
    group: "other",
    flags: [
      {
        long: "--json",
        value: "-",
        anyValue: true,
        summary: "Read the tool's arguments as one JSON object from stdin (the only source; `-`).",
      },
    ],
    text: false,
    noTextReason: "stdout is the tool's own text",
    examples: [
      "pelegate tool",
      "pelegate tool list_agents --json - </dev/null",
      `echo '{"agent":"reviewer"}' | pelegate tool stop_agent --json -`,
    ],
    exitCodes: {
      [EXIT_OK]: "the tool ran; its text is on stdout",
      [EXIT_TOOL_ERROR]: "the tool reported an error; its text is on stderr",
      [EXIT_SERVICE]: "the owner could not be reached, or refused this caller",
      [EXIT_USAGE]: "unknown tool, or bad input on stdin",
    },
    env: ["PELEGATE_TOOL_SOCKET", "PELEGATE_TOOL_TOKEN"],
    build: ({ flags, positionals }) => {
      if (positionals.length > 1)
        return {
          error: `\`tool\` takes one tool name, got ${JSON.stringify(positionals.join(" "))}. Action: pass the arguments as JSON on stdin with \`--json -\`.`,
        };
      const [tool] = positionals;
      const json = flags.get("--json");
      if (json !== undefined && json !== "-")
        return {
          error: `\`--json\` reads stdin only, so its value must be \`-\`, got ${JSON.stringify(json)}. Action: pipe the JSON in and pass \`--json -\`.`,
        };
      if (tool === undefined && json !== undefined)
        return {
          error:
            "`--json -` needs a tool name. Action: run `pelegate tool <name> --json -`; run plain `pelegate tool` to list the names.",
        };
      if (tool !== undefined && json === undefined)
        return {
          error: `\`tool ${tool}\` needs its arguments as JSON on stdin. Action: run \`echo '{}' | pelegate tool ${tool} --json -\` (use \`{}\` when the tool takes none).`,
        };
      return {
        command: {
          name: "tool",
          ...(tool === undefined ? {} : { tool }),
          json: json !== undefined,
        },
      };
    },
  },
  freehand: {
    key: "freehand",
    path: ["freehand"],
    args: "",
    summary: "Run FreeHand as an owner of delegated agents (interactive)",
    description:
      "Start FreeHand's web server, create a session in this folder and use it from this terminal as a line-mode client, as an owner: agents delegated from it report back into the conversation, and `pelegate message <name> <text>` from another process reaches it. The launcher keeps FreeHand's address and token in memory and never prints them. It asks before trusting the folder (default no); --trust answers yes for scripts. The FreeHand it runs is launch.freehandCommand; its home is FREEHAND_HOME (default ~/.freehand). Run it inside an hc terminal. Type a message and press Enter; Ctrl-C interrupts the running turn, a second Ctrl-C or /quit exits.",
    group: "freehand",
    experimental: true,
    flags: [
      {
        long: "--trust",
        switch: true,
        summary:
          "Trust this folder in FreeHand without asking (FreeHand then loads its AGENTS.md and skills).",
      },
      {
        long: "--agents-md",
        switch: true,
        summary:
          "First write a short pelegate block into $FREEHAND_HOME/AGENTS.md that teaches the model the owner tools; re-running replaces it in place.",
      },
      {
        long: "--no-agents-md",
        switch: true,
        summary:
          "Remove that block from $FREEHAND_HOME/AGENTS.md and exit; the rest of the file stays.",
      },
    ],
    text: false,
    noTextReason: "it is an interactive session",
    examples: ["pelegate freehand --agents-md", "pelegate freehand --trust"],
    exitCodes: {
      [EXIT_OK]: "quit by the user, or the instructions block was removed",
      [EXIT_SERVICE]: "FreeHand's server ended or became unreachable",
      [EXIT_USAGE]: "could not start (FreeHand, data root, hc or tool server problem)",
    },
    env: [
      "PELEGATE_CLI_NAME",
      "PELEGATE_DATA_DIR",
      "PI_CODING_AGENT_DIR",
      "PELEGATE_CLI_DEBUG",
      "FREEHAND_HOME",
      "HC_TERMINAL_ID",
      "HC_TERMINAL_SOCKET",
    ],
    build: (input) => {
      const writeInstructions = input.flags.has("--agents-md");
      const removeInstructions = input.flags.has("--no-agents-md");
      if (writeInstructions && removeInstructions)
        return {
          error: "`--agents-md` and `--no-agents-md` contradict each other. Action: pass only one.",
        };
      return {
        command: {
          name: "freehand",
          trust: input.flags.has("--trust"),
          writeInstructions,
          removeInstructions,
        },
      };
    },
  },
  "hook settings": {
    key: "hook settings",
    path: ["hook", "settings"],
    args: "",
    summary: "Print Claude Code settings JSON that registers the hooks",
    description:
      "Print the Claude Code settings JSON that registers the hooks, with absolute node and script paths.",
    group: "claude",
    experimental: true,
    flags: [],
    text: false,
    noTextReason: "the output is a settings file",
    examples: ["pelegate hook settings > /tmp/hook.json && claude --settings /tmp/hook.json"],
    exitCodes: { [EXIT_OK]: "printed" },
    env: [],
    build: () => ({ command: { name: "hook", action: "settings" } }),
  },
  "hook mcp-config": {
    key: "hook mcp-config",
    path: ["hook", "mcp-config"],
    args: "",
    summary: "Print the Claude Code MCP server config (mcpServers)",
    description: "Print the mcpServers object for `claude --mcp-config` or a project .mcp.json.",
    group: "claude",
    experimental: true,
    flags: [],
    text: false,
    noTextReason: "the output is a config file",
    examples: ["pelegate hook mcp-config"],
    exitCodes: { [EXIT_OK]: "printed" },
    env: [],
    build: () => ({ command: { name: "hook", action: "mcp-config" } }),
  },
  "hook rewake": {
    key: "hook rewake",
    path: ["hook", "rewake"],
    args: "",
    summary: "Wait for a message or notice and wake Claude Code (run by the hook)",
    description:
      'Run by Claude Code\'s asyncRewake hook, not by hand: wait for a peer message or an owner notice, then exit 2 with it on stderr so Claude Code wakes. A delivery is led by a fixed notice, immediately before the delivered text, that a delivered message follows and is not an error (Claude Code labels every asyncRewake exit 2 a "Stop hook blocking error"); the envelope follows unchanged. Warnings, log lines and alerts reach stderr as they happen, ahead of the notice; only the delivered text waits for the exit code. A failure never exits nonzero except 2, because a hook failure must not disturb the session: it exits 0 with at most one stderr line.',
    group: "claude",
    experimental: true,
    hidden: true,
    flags: [TIMEOUT_FLAG(DEFAULT_REWAKE_TIMEOUT_MS)],
    text: false,
    noTextReason: "stderr carries the envelope for Claude Code",
    examples: ["pelegate hook rewake --timeout-ms 60000"],
    exitCodes: {
      [EXIT_OK]: "timed out, or a failure reported on one stderr line",
      [EXIT_SERVICE]: "delivered: the message is on stderr and wakes Claude Code",
    },
    env: PEER_ENV,
    build: (input) => ({
      command: {
        name: "hook",
        action: "rewake",
        timeoutMs: timeoutMs(input, DEFAULT_REWAKE_TIMEOUT_MS),
      },
    }),
  },
  "hook stop": {
    key: "hook stop",
    path: ["hook", "stop"],
    args: "",
    summary: "Record a finished turn for the owner (run by the hook)",
    description:
      "Run by Claude Code's Stop hook, not by hand: in a delegated child, record the finished turn for the owner; otherwise do nothing. Always exits 0, with at most one stderr line on failure.",
    group: "claude",
    experimental: true,
    hidden: true,
    flags: [],
    text: false,
    noTextReason: "it prints no result",
    examples: ["pelegate hook stop"],
    exitCodes: { [EXIT_OK]: "always" },
    env: PEER_ENV,
    build: () => ({ command: { name: "hook", action: "stop" } }),
  },
  version: {
    key: "version",
    path: ["version"],
    args: "",
    summary: "Print the version (same as --version)",
    description: "Print `pelegate <version>` to stdout.",
    group: "other",
    flags: [],
    text: false,
    noTextReason: "it prints one line",
    examples: ["pelegate --version"],
    exitCodes: { [EXIT_OK]: "printed" },
    env: [],
  },
  help: {
    key: "help",
    path: ["help"],
    args: "[<command>...]",
    summary: "Show help for a command",
    description:
      "Show the help for a command: `pelegate help hook rewake` is `pelegate hook rewake --help`. Without a command, show the overview.",
    group: "other",
    flags: [],
    text: false,
    noTextReason: "it prints help",
    examples: ["pelegate help message"],
    exitCodes: { [EXIT_OK]: "printed", [EXIT_USAGE]: "unknown command" },
    env: [],
  },
} as const satisfies Record<CommandKey, CommandSpec>;

/** The listing order: peer commands, then the Claude Code group, then the rest. */
const ORDER: readonly CommandKey[] = [
  "whoami",
  "peers",
  "message",
  "watch",
  "mcp",
  "tool",
  "freehand",
  "hook settings",
  "hook mcp-config",
  "hook rewake",
  "hook stop",
  "version",
  "help",
];

export const COMMANDS: readonly CommandSpec[] = ORDER.map((key) => SPECS[key]);

/** The spec whose path equals `path`, if any. */
export function findCommand(path: readonly string[]): CommandSpec | undefined {
  return COMMANDS.find(
    (c) => c.path.length === path.length && c.path.every((w, i) => w === path[i]),
  );
}

/** Words that open a command group (`hook`), with the group's own page text. */
export const PARENTS: Readonly<Record<string, { summary: string; description: string }>> = {
  hook: {
    summary: "Claude Code hook plumbing",
    description:
      "Claude Code hook plumbing. `settings` and `mcp-config` print configuration; `rewake` and `stop` are run by Claude Code itself through the settings `settings` prints, not by hand.",
  },
};
