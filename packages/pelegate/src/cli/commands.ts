// The CLI's command table: the single source for the parser (args.ts), the help text and the
// generated command reference in docs/cli.md (help.ts, `npm run docs:cli`). Adding a command means
// adding a `CommandKey`, a `Command` variant and one entry here; the types fail to compile
// otherwise, and commands.test.ts checks that every entry is complete. Pure: no I/O.

import type { Command } from "./args.ts";
import { EXIT_OK, EXIT_SERVICE, EXIT_TIMEOUT, EXIT_USAGE } from "./run.ts";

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
  | "status-line"
  | "hook settings"
  | "hook mcp-config"
  | "hook rewake"
  | "hook prompt"
  | "hook stop"
  | "trace status"
  | "trace keep"
  | "trace export"
  | "trace clear"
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
    case "status-line":
      return command.name;
    case "hook":
      return `hook ${command.action}`;
    case "trace":
      return `trace ${command.action}`;
  }
}

/** Where a command is listed in `pelegate --help`. */
export type Group = "peer" | "trace" | "claude" | "other";

/** An environment variable the CLI reads, described once and referenced by name from the entries. */
export const ENV_VARS = {
  PELEGATE_CLI_SESSION_ID:
    "Session id, which is the peer id others address. Else CLAUDE_CODE_SESSION_ID.",
  COLUMNS: "Set by Claude Code: the width of the terminal.",
  CLAUDE_CODE_SESSION_ID:
    "Session id Claude Code sets; used when PELEGATE_CLI_SESSION_ID is unset.",
  PELEGATE_CLI_NAME: "Display name (default: <host>-<terminal id>).",
  PELEGATE_DATA_DIR:
    "Root of mailboxes, peer inboxes, evidence, locks and traces (default: <agent dir>/pelegate).",
  PI_CODING_AGENT_DIR:
    "Agent directory that holds settings.json and the default data root (default: ~/.pi/agent).",
  PELEGATE_CLI_DEBUG: "Set to 1 to print debug logs to stderr.",
  PELEGATE_CLI_PROJECT_TRUSTED: "Set to 1 to load project settings and definitions.",
  HC_TERMINAL_ID: "Set by hc: the terminal this process runs in.",
  HC_TERMINAL_SOCKET: "Set by hc: the socket of the core this terminal belongs to.",
} as const;
export type EnvName = keyof typeof ENV_VARS;

/** The exit codes, described once; entries list the subset each can return. */
export const EXIT_MEANINGS = {
  [EXIT_OK]: "success",
  [EXIT_SERVICE]: "service failure",
  [EXIT_TIMEOUT]: "watch timed out",
  [EXIT_USAGE]: "usage or configuration error",
} as const;

/** One `--name [VALUE]` option of a command. */
export interface FlagSpec {
  long: string;
  /** Placeholder for the value, e.g. `N`; the value must be a positive whole number unless `words` is set. */
  value?: string;
  /** The value is text: what it is, for the usage error, such as `the name of a kept window`. */
  words?: string;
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

/** The trace commands work on files: they need no session and no hc. */
const TRACE_ENV = [
  "PELEGATE_DATA_DIR",
  "PI_CODING_AGENT_DIR",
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
    description:
      "List the other live peer sessions hc knows: id, name, terminal and cwd, and the machine of one that runs elsewhere, which cannot be messaged. Machines that are not connected are named.",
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
      "Send <text> to <peer>, given by session id or unique name. The words after the peer are joined with single spaces and are never read as options; use `--` before the peer to pass a peer or text that starts with a dash. A peer listed with a machine runs elsewhere and cannot be messaged: the command refuses it and sends nothing. For any other peer, delivery is to its inbox, and it sees the message when it next checks or wakes.",
    group: "peer",
    flags: [],
    text: true,
    flagsEndAtPositional: true,
    examples: ['pelegate message reviewer "tests pass, please look at the diff"'],
    exitCodes: {
      [EXIT_OK]: "delivered to the peer's inbox",
      [EXIT_SERVICE]:
        "refused: unknown or ambiguous peer, a peer on another machine, peers disabled, or a service failure",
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
  "status-line": {
    key: "status-line",
    path: ["status-line"],
    args: "",
    summary: "Print this session's agents on one line, for Claude Code's statusLine",
    description:
      "Run by Claude Code's statusLine setting, with its JSON on stdin: print one line with the agents this session started, each with its label, state and age, those that need you first. The states are those pelegate's MCP server in this session last published, which list_agents is made from too. It reads one file, contacts nothing and changes nothing. With no agents, no pelegate in the session or a file it cannot read it prints nothing and exits 0.",
    group: "claude",
    experimental: true,
    flags: [],
    text: false,
    noTextReason: "the output is always one line of text",
    examples: ["pelegate status-line < /dev/null"],
    exitCodes: {
      [EXIT_OK]: "printed, or nothing to show or read",
      [EXIT_USAGE]: "an unknown flag or argument",
    },
    env: [
      "PELEGATE_CLI_SESSION_ID",
      "CLAUDE_CODE_SESSION_ID",
      "COLUMNS",
      "PELEGATE_DATA_DIR",
      "PI_CODING_AGENT_DIR",
      "PELEGATE_CLI_DEBUG",
      "HC_TERMINAL_ID",
      "HC_TERMINAL_SOCKET",
    ],
    build: () => ({ command: { name: "status-line" } }),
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
      'Run by Claude Code\'s asyncRewake hook, not by hand: wait for a peer message or an owner notice, then exit 2 with it on stderr so Claude Code wakes. A delivery is led by a fixed notice, immediately before the delivered text, that a delivered message follows and is not an error (Claude Code labels every asyncRewake exit 2 a "Stop hook blocking error"); the envelope follows unchanged. The notice also names a delivery id, by which `hook prompt` confirms that the text entered the conversation; until then the text is kept. Warnings, log lines and alerts reach stderr as they happen, ahead of the notice; only the delivered text waits for the exit code. A failure never exits nonzero except 2, because a hook failure must not disturb the session: it exits 0 with at most one stderr line.',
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
  "hook prompt": {
    key: "hook prompt",
    path: ["hook", "prompt"],
    args: "",
    summary: "Confirm delivered text as a turn starts (run by the hook)",
    description:
      "Run by Claude Code's UserPromptSubmit hook, not by hand: record that a turn started and delete the delivered text the prompt holds (in a session that no `hook rewake` served, do nothing). Prints nothing on stdout and always exits 0, with at most one stderr line on failure.",
    group: "claude",
    experimental: true,
    hidden: true,
    flags: [],
    text: false,
    noTextReason: "it prints no result",
    examples: ["pelegate hook prompt"],
    exitCodes: { [EXIT_OK]: "always" },
    env: PEER_ENV,
    build: () => ({ command: { name: "hook", action: "prompt" } }),
  },
  "hook stop": {
    key: "hook stop",
    path: ["hook", "stop"],
    args: "",
    summary: "Record that a turn ended (run by the hook)",
    description:
      "Run by Claude Code's Stop hook, not by hand: in a delegated child, record the finished turn for the owner; elsewhere, record that the session's turn ended. Always exits 0, with at most one stderr line on failure.",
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
  "trace status": {
    key: "trace status",
    path: ["trace", "status"],
    args: "",
    summary: "Show whether agents record a trace, and what is recorded",
    description:
      "Show whether `trace.enabled` is on in your settings, then what the files hold: their size, the time they cover, the processes, the operations that were lost, and the kept windows. A session reads the setting when it starts, so one that already runs goes on as it began, and a delegated agent does as its owner.",
    group: "trace",
    flags: [],
    text: true,
    examples: ["pelegate trace status --text"],
    exitCodes: { [EXIT_OK]: "printed", [EXIT_SERVICE]: "the trace files cannot be listed" },
    env: TRACE_ENV,
    build: () => ({ command: { name: "trace", action: "status" } }),
  },
  "trace keep": {
    key: "trace keep",
    path: ["trace", "keep"],
    args: "",
    summary: "Keep what is recorded now from being deleted",
    description:
      "Keep the trace files of all processes as they are now, and print the directory that holds them. It takes a little longer than `trace.flushMs`, so that what the processes still have in memory gets in. A kept window stays until `pelegate trace clear`; at most `trace.keptMax` are kept. It holds ids, process ids and times and is not made to be shared: export it for that.",
    group: "trace",
    flags: [],
    text: true,
    examples: ["pelegate trace keep --text"],
    exitCodes: {
      [EXIT_OK]: "kept",
      [EXIT_SERVICE]: "refused: nothing recorded, too many windows, no hard links, or a file error",
    },
    env: TRACE_ENV,
    build: () => ({ command: { name: "trace", action: "keep" } }),
  },
  "trace export": {
    key: "trace export",
    path: ["trace", "export"],
    args: "<file>",
    summary: "Write one file that Perfetto opens (ui.perfetto.dev)",
    description:
      "Write what is recorded now, or a kept window, to <file> in the Chrome JSON format, which https://ui.perfetto.dev opens. An existing file is refused. The file is made to be shared: it holds no ids, process ids, paths, labels or clock times. It still shows how many agents ran and when they worked, relative to each other.",
    group: "trace",
    flags: [
      {
        long: "--from",
        value: "WINDOW",
        words: "the name of a kept window",
        summary: "Export this kept window (its name or directory) instead of the live files.",
      },
    ],
    text: true,
    examples: ["pelegate trace export slow-launch.json --text"],
    exitCodes: {
      [EXIT_OK]: "written",
      [EXIT_SERVICE]:
        "refused: nothing to export, no such window, the file exists, or a file error",
      [EXIT_USAGE]: "no file, or more than one",
    },
    env: TRACE_ENV,
    build: ({ flags, positionals }) => {
      const [file, ...more] = positionals;
      if (file === undefined || file === "" || more.length > 0)
        return {
          error: `\`trace export\` needs one file to write, got ${positionals.length === 0 ? "none" : JSON.stringify(positionals.join(" "))}. Action: run \`pelegate trace export <file>\`; quote a name that has spaces.`,
        };
      const from = flags.get("--from");
      return {
        command: { name: "trace", action: "export", file, ...(from === undefined ? {} : { from }) },
      };
    },
  },
  "trace clear": {
    key: "trace clear",
    path: ["trace", "clear"],
    args: "",
    summary: "Delete all trace files and kept windows",
    description:
      "Delete the live trace files, every kept window and what a killed `trace keep` left. Exported files stay. A process that still records starts a new file. A `trace keep` that is running fails with a message.",
    group: "trace",
    flags: [],
    text: true,
    examples: ["pelegate trace clear --text"],
    exitCodes: { [EXIT_OK]: "nothing is left", [EXIT_SERVICE]: "something could not be deleted" },
    env: TRACE_ENV,
    build: () => ({ command: { name: "trace", action: "clear" } }),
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

/** The listing order: peer commands, the trace, then the Claude Code group, then the rest. */
const ORDER: readonly CommandKey[] = [
  "whoami",
  "peers",
  "message",
  "watch",
  "trace status",
  "trace keep",
  "trace export",
  "trace clear",
  "mcp",
  "status-line",
  "hook settings",
  "hook mcp-config",
  "hook rewake",
  "hook prompt",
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
  trace: {
    summary: "What each agent process did and how long it took",
    description:
      "What each agent process did and how long it took. Recording is off until `trace.enabled` is on in your settings. These commands need no session and no hc.",
  },
  hook: {
    summary: "Claude Code hook plumbing",
    description:
      "Claude Code hook plumbing. `settings` and `mcp-config` print configuration; `rewake` and `stop` are run by Claude Code itself through the settings `settings` prints, not by hand.",
  },
};
