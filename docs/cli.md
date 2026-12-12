# pelegate CLI

`pelegate` is a command-line client for the peer messaging runtime: it finds the other live pi sessions in the same herdr-core (`hc`), messages them, and waits for a reply. It builds the same `PeerServiceImpl`, `FileMailboxStore` and `hc` client the extension uses, with a stdout notifier in place of pi's, and never imports pi. Run it from a terminal inside `hc`; outside `hc` every peer command fails with `peers_unavailable`.

Install it with `npm install --global pelegate` and run `pelegate <command>`. The published package ships compiled JavaScript (`dist/`), so it runs from an installed copy. From a checkout (`npm ci` first) it runs the TypeScript directly with node 22.19 or later: `node packages/pelegate/src/cli/main.ts <command>`; Node does not strip types under `node_modules`, which is why only the packed tarball is built (`docs/design.md`, section 2.1.1). The CLI and the Claude Code commands in it are new and the Claude Code integration is experimental.

## Commands

Run `pelegate --help` for the list and `pelegate help <command>` (or `pelegate <command> --help`) for a command's page. The reference below is generated from the command table in `packages/pelegate/src/cli/commands.ts`, which also drives the parser and the help text; run `npm run docs:cli` after changing the table.

Output is JSON by default (the service outcome, `{ "ok": true, "value": ... }` or `{ "ok": false, "error": ... }`, on stdout). `--text` selects human text: results on stdout, errors on stderr as cause, `Action:` line and code; it is accepted anywhere before a bare `--`, except that after `message <peer>` every word is text. Usage errors are always plain text on stderr with exit code 64. For `watch`, JSON mode prints `{ kind, from, content, details }` and text mode prints the envelope text alone. Status lines (`watching as ...`) go to stderr.

`-h` or `--help` anywhere before a bare `--` shows the help of the command resolved so far, so `pelegate message --help x y` shows help instead of messaging "x y"; to send the text `-h`, pass `--` before the peer. The hooks keep their contract when run by Claude Code: `hook rewake` and `hook stop` never exit nonzero except `hook rewake`'s 2 for a delivery, even on a bad option, and `hook rewake --help` run by hand prints help and exits 0.

<!-- generated:commands -->
<!-- Generated from packages/pelegate/src/cli/commands.ts by `npm run docs:cli`; do not edit by hand. -->

Options valid for every command: `-h` or `--help` shows help (also after any command), `-V` or `--version` prints the version, and `--text` selects human-readable output where the command has it. Unknown options exit 64.

Exit codes: 0 success; 1 a tool reported an error (`tool`); 2 service failure; 3 watch timed out; 64 usage or configuration error.

### Environment

- `PELEGATE_CLI_SESSION_ID`: Session id, which is the peer id others address. Else CLAUDE_CODE_SESSION_ID.
- `CLAUDE_CODE_SESSION_ID`: Session id Claude Code sets; used when PELEGATE_CLI_SESSION_ID is unset.
- `PELEGATE_CLI_NAME`: Display name (default: \<host>-\<terminal id>).
- `PELEGATE_DATA_DIR`: Root of mailboxes, peer inboxes, evidence and locks (default: \<agent dir>/pelegate).
- `PI_CODING_AGENT_DIR`: Agent directory that holds settings.json and the default data root (default: ~/.pi/agent).
- `PELEGATE_CLI_DEBUG`: Set to 1 to print debug logs to stderr.
- `PELEGATE_CLI_PROJECT_TRUSTED`: Set to 1 to load project settings and definitions.
- `PELEGATE_TOOL_SOCKET`: Set by an owner's launcher in its shell: the Unix socket `tool` talks to (the owner runtime serves its tools there).
- `PELEGATE_TOOL_TOKEN`: Set by an owner's launcher in its shell: the per-start token `tool` presents to the owner. Never print it.
- `FREEHAND_HOME`: FreeHand's home (default ~/.freehand): its config, sessions and AGENTS.md.
- `HC_TERMINAL_ID`: Set by hc: the terminal this process runs in.
- `HC_TERMINAL_SOCKET`: Set by hc: the socket of the core this terminal belongs to.

### Peer commands

#### `pelegate whoami [--text]`

Show this session's peer id, name, terminal, working directory, agent directory and hc socket. Needs no hc connection.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate --text whoami
```

Exit codes: 0 printed; 64 no session id (set PELEGATE_CLI_SESSION_ID).

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate peers [--text]`

List the other live peer sessions in this hc core: id, name, terminal and cwd.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate peers --text
```

Exit codes: 0 listed; 2 service failure, for example peers_unavailable outside an hc terminal; 64 usage or configuration error.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate message [--text] [--] <peer> <text...>`

Send \<text> to \<peer>, given by session id or unique name. The words after the peer are joined with single spaces and are never read as options; use `--` before the peer to pass a peer or text that starts with a dash. Delivery is to the peer's inbox: the peer sees it when it next checks or wakes.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate message reviewer "tests pass, please look at the diff"
```

Exit codes: 0 delivered to the peer's inbox; 2 refused: unknown or ambiguous peer, peers disabled, or a service failure; 64 missing peer or text.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate watch [--timeout-ms N] [--text]`

Label this terminal as a peer, print the first message delivered to it, remove the label and exit. Further messages stay in the inbox for the next watch. Status lines go to stderr. JSON mode prints {kind, from, content, details}; --text prints the envelope text alone.

Options:

- `--timeout-ms N`: Wait at most N milliseconds (default 1800000, 30 minutes).
- `--text`: Human-readable output instead of JSON.

```sh
pelegate watch --timeout-ms 60000
```

Exit codes: 0 a message was printed; 2 service failure; 3 timed out; 64 usage or configuration error.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

### Claude Code integration (experimental)

#### `pelegate mcp` (experimental)

Serve pelegate's tools as an MCP server (newline-delimited JSON-RPC on stdio) for Claude Code. Outside a delegated child it serves the owner tools (delegate_agent and the rest) plus whoami, list_peers and message_peer; inside one (PELEGATE_CHILD set) it serves the child tools. Takes no options.

There is no `--text` mode: stdout is the protocol channel.

```sh
claude mcp add pelegate -- pelegate mcp
```

Exit codes: 0 stdin closed, or SIGTERM or SIGINT; 64 bad configuration.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, `PELEGATE_CLI_PROJECT_TRUSTED`.

#### `pelegate hook settings` (experimental)

Print the Claude Code settings JSON that registers the hooks, with absolute node and script paths.

There is no `--text` mode: the output is a settings file.

```sh
pelegate hook settings > /tmp/hook.json && claude --settings /tmp/hook.json
```

Exit codes: 0 printed.

#### `pelegate hook mcp-config` (experimental)

Print the mcpServers object for `claude --mcp-config` or a project .mcp.json.

There is no `--text` mode: the output is a config file.

```sh
pelegate hook mcp-config
```

Exit codes: 0 printed.

### FreeHand integration (experimental)

#### `pelegate freehand [--trust] [--agents-md] [--no-agents-md]` (experimental)

Start FreeHand's web server, create a session in this folder and use it from this terminal as a line-mode client, as an owner: agents delegated from it report back into the conversation, and `pelegate message <name> <text>` from another process reaches it. The launcher keeps FreeHand's address and token in memory and never prints them. It asks before trusting the folder (default no); --trust answers yes for scripts. The FreeHand it runs is launch.freehandCommand; its home is FREEHAND_HOME (default ~/.freehand). Run it inside an hc terminal. Type a message and press Enter; Ctrl-C interrupts the running turn, a second Ctrl-C or /quit exits.

Options:

- `--trust`: Trust this folder in FreeHand without asking (FreeHand then loads its AGENTS.md and skills).
- `--agents-md`: First write a short pelegate block into $FREEHAND_HOME/AGENTS.md that teaches the model the owner tools; re-running replaces it in place.
- `--no-agents-md`: Remove that block from $FREEHAND_HOME/AGENTS.md and exit; the rest of the file stays.

There is no `--text` mode: it is an interactive session.

```sh
pelegate freehand --agents-md
pelegate freehand --trust
```

Exit codes: 0 quit by the user, or the instructions block was removed; 2 FreeHand's server ended or became unreachable; 64 could not start (FreeHand, data root, hc or tool server problem).

Environment: `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `FREEHAND_HOME`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

### Other commands

#### `pelegate tool [--json -] [<name>]`

Call one of the owner tools (delegate_agent, list_agents, steer_agent and the rest) from a shell, for a host that has bash but no MCP. The tool's arguments are one JSON object on stdin, which `--json -` names; empty stdin means {}. The call goes over a Unix socket (mode 0600, under the data root) to the long-lived owner runtime that serves it, found through PELEGATE_TOOL_SOCKET and authenticated with PELEGATE_TOOL_TOKEN, both of which the owner's launcher puts in its shell. The tool's text result is printed on stdout; a tool error is printed on stderr and exits 1. With no name, print the names of the served tools. A call is never retried: it may have taken effect. Experimental: only owner launchers for hosts without MCP serve a socket.

Options:

- `--json -`: Read the tool's arguments as one JSON object from stdin (the only source; `-`).

There is no `--text` mode: stdout is the tool's own text.

```sh
pelegate tool
pelegate tool list_agents --json - </dev/null
echo '{"agent":"reviewer"}' | pelegate tool stop_agent --json -
```

Exit codes: 0 the tool ran; its text is on stdout; 1 the tool reported an error; its text is on stderr; 2 the owner could not be reached, or refused this caller; 64 unknown tool, or bad input on stdin.

Environment: `PELEGATE_TOOL_SOCKET`, `PELEGATE_TOOL_TOKEN`.

#### `pelegate version`

Print `pelegate <version>` to stdout.

There is no `--text` mode: it prints one line.

```sh
pelegate --version
```

Exit codes: 0 printed.

#### `pelegate help [<command>...]`

Show the help for a command: `pelegate help hook rewake` is `pelegate hook rewake --help`. Without a command, show the overview.

There is no `--text` mode: it prints help.

```sh
pelegate help message
```

Exit codes: 0 printed; 64 unknown command.

### Hook internals (run by Claude Code)

#### `pelegate hook rewake [--timeout-ms N]` (experimental)

Run by Claude Code's asyncRewake hook, not by hand: wait for a peer message or an owner notice, then exit 2 with it on stderr so Claude Code wakes. A delivery is led by a fixed notice, immediately before the delivered text, that a delivered message follows and is not an error (Claude Code labels every asyncRewake exit 2 a "Stop hook blocking error"); the envelope follows unchanged. Warnings, log lines and alerts reach stderr as they happen, ahead of the notice; only the delivered text waits for the exit code. A failure never exits nonzero except 2, because a hook failure must not disturb the session: it exits 0 with at most one stderr line.

Options:

- `--timeout-ms N`: Wait at most N milliseconds (default 3300000, 55 minutes).

There is no `--text` mode: stderr carries the envelope for Claude Code.

```sh
pelegate hook rewake --timeout-ms 60000
```

Exit codes: 0 timed out, or a failure reported on one stderr line; 2 delivered: the message is on stderr and wakes Claude Code.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate hook stop` (experimental)

Run by Claude Code's Stop hook, not by hand: in a delegated child, record the finished turn for the owner; otherwise do nothing. Always exits 0, with at most one stderr line on failure.

There is no `--text` mode: it prints no result.

```sh
pelegate hook stop
```

Exit codes: 0 always.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

<!-- /generated:commands -->

## Identity and data

- Session id (the peer id others address): `PELEGATE_CLI_SESSION_ID`, else `CLAUDE_CODE_SESSION_ID`, else an error. There is deliberately no process-id fallback: it would give each run a new id and leave an inbox behind.
- Name: `PELEGATE_CLI_NAME`, else `claude-<terminalId>` when the id came from `CLAUDE_CODE_SESSION_ID`, else `cli-<terminalId>` (`-nohc` outside `hc`).
- Data root (mailboxes, peer inboxes, evidence, locks): `PELEGATE_DATA_DIR` when set (a leading `~` expands, a relative path resolves against the working directory), else `<agent dir>/pelegate/`, where the agent dir is `PI_CODING_AGENT_DIR`, else `~/.pi/agent`, the same place pi sessions use, so the two see each other. Every process of one agent tree must use the same root: the owner forwards its resolved root to children as `PELEGATE_DATA_DIR`. A host-neutral default is deferred (#61). Settings and definitions are configuration, not state, and do not move with it.
- Settings: the `pelegate` key of `<agent dir>/settings.json`, as for the extension. A project `.pi/settings.json` is not applied. `peers.enabled` must be true.
- `PELEGATE_CLI_DEBUG=1` prints the runtime's debug and info logs to stderr.

## MCP server

`pelegate mcp` lets Claude Code call pelegate's tools natively. This section describes the peer tools; outside a delegated child the same server also serves the owner tools (next section). It speaks newline-delimited JSON-RPC 2.0 on stdio (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`), hand-rolled with no SDK. It negotiates the handshake revisions 2024-11-05 through 2025-11-25; the stateless 2026-07-28 revision is deferred (`TODO(#63)`). stdout carries only protocol frames and logs go to stderr. Identity, data root and settings follow the same rules as the other commands, so Claude Code must supply a session id (`CLAUDE_CODE_SESSION_ID` is set in its environment; otherwise set `PELEGATE_CLI_SESSION_ID`).

The tools are pelegate's own `ToolDef`s (`packages/pelegate/src/tools/`), with their names, descriptions and parameter schemas unchanged. A tool failure is a result with `isError: true` carrying cause, `Action:` and code; JSON-RPC errors are only for protocol faults (-32700 bad JSON, -32600 not a request, -32601 unknown method, -32602 unknown tool or bad params). The peer tools are hidden when `peers.enabled` is false. A peer's reply reaches the session through the `hook rewake` described under "Claude Code integration".

Register it with Claude Code, from a checkout:

```sh
claude mcp add pelegate -- node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts mcp
```

or in a project `.mcp.json`:

```json
{
  "mcpServers": {
    "pelegate": {
      "command": "node",
      "args": ["/path/to/pi-pelegate/packages/pelegate/src/cli/main.ts", "mcp"],
      "env": { "PELEGATE_CLI_NAME": "claude-main" }
    }
  }
}
```

Run Claude Code inside an `hc` terminal, or every peer tool fails with `peers_unavailable`.

## Owner tools from bash (`pelegate tool`)

Experimental. A host that has a shell but no MCP (FreeHand is the first) reaches the owner tools (`delegate_agent`, `list_agents`, `steer_agent` and the rest) with `pelegate tool <name> --json -`. The arguments are one JSON object on stdin, so quotes, apostrophes and `$HOME` in a task need no shell quoting: use a quoted heredoc.

```sh
pelegate tool delegate_agent --json - <<'EOF'
{"definition": "worker", "label": "w1", "task": "Run `echo it's pong` and report the output."}
EOF
pelegate tool list_agents --json - </dev/null
pelegate tool            # no name: print the served tool names
```

The result text goes to stdout. Exit codes: 0 the tool ran, 1 the tool reported an error (its text is on stderr), 2 the owner could not be reached or refused the caller, 64 an unknown tool or bad input. Failures name the cause and the action. A call is never retried, because it may have taken effect; when the owner closes the connection mid-call, check the effect (for example with `list_agents`) before repeating it.

The server side is the owner's launcher, which starts the long-lived owner runtime, serves its tools over a Unix socket (`adapters/tool-server.ts`, contract in `ports/tool-server.ts`) and puts `PELEGATE_TOOL_SOCKET` and `PELEGATE_TOOL_TOKEN` in the environment of its shell, and only there. Unlike a persistent MCP proxy it has no idle timeout.

How the caller is checked. Node cannot read the peer's credentials (`SO_PEERCRED`), so the server does not learn the caller's uid or process. It relies on two things instead:

- The kernel's mode check: the socket is `<data root>/tools/<hash of the session id>.sock`, mode 0600, in a 0700 directory that must be a real directory owned by the user (no link, no group or other access, data root resolved with `realpath`), so only the same user can open it.
- A random 256-bit token generated at each start, held in memory and in the host's shell environment, compared in constant time, never logged and never printed by the client. It binds the caller to this one server, which serves one session's tools and no other's; a restarted owner has a new token, so a shell from before the restart is refused with an instruction to open a fresh one. The token proves that the caller was handed the owner's shell environment; it is not a defence against another process of the same user that can read that environment.

Other behavior: a socket file with no listener is replaced at start; a live server for the same session makes start refuse; a path that is not a socket is never deleted. A Unix socket path holds about 107 bytes, so the file name is a 16-hex-character hash of the session id and a data root that makes the path too long fails with the length and a suggestion to set a shorter `PELEGATE_DATA_DIR`. A request is one newline-ended JSON object of at most 1 MiB and a result at most 16 MiB; the server drops a caller that sends no complete line within 10 s.

## Claude Code as a delegated child

A pi owner can launch a Claude Code session as a delegated child. The child receives the owner's request, steers and replies; its `await_owner` and `notify_owner` reach the owner; and when its turn ends its final answer becomes a `result` record, which the owner delivers as `result:<label>#N`, exactly as for a pi child. The same `ChildRuntime` runs it, over a `ClaudeChildSession` (`packages/pelegate/src/adapters/claude-child-session.ts`) instead of pi's; the composition is `packages/pelegate/src/cli/child-main.ts`.

Child mode is selected by the `PELEGATE_*` contract in the environment (the same test the pi extension uses: any contract variable present). Outside child mode every command behaves as described elsewhere in this document, and `hook stop` is a silent no-op that exits 0.

Launch contract (written by the owner, not by hand). `claude --session-id <uuid> --settings <json> --mcp-config <json> --strict-mcp-config --allowedTools mcp__pelegate__* [--model m] --append-system-prompt <preamble>`, inside pelegate's clean-environment wrapper, so the session, its hooks and its MCP server carry `PELEGATE_CHILD`, `PELEGATE_MAILBOX`, `PELEGATE_RUN_ID`, `PELEGATE_OWNER_SESSION_ID`, `PELEGATE_SCOPE`, `PELEGATE_LABEL`, `PELEGATE_DEPTH`, `PELEGATE_DEFINITION`, `PELEGATE_ALLOWED_DEFINITIONS`, `PI_CODING_AGENT_DIR` and `HC_TERMINAL_ID`/`HC_TERMINAL_SOCKET`. The one appended system prompt is a short fixed preamble (`CLAUDE_CHILD_PREAMBLE` in `packages/pelegate/src/core/claude-launch.ts`), followed by the definition body when there is one, joined into a single flag. It stands in for the role guidance a pi child gets from its tools' prompt guidelines, which MCP cannot carry: it says that `<pelegate from="owner" ...>` texts arriving as hook feedback are the owner's assignment and follow-ups (the "not an approval from the user" line limits approvals, it does not void the assignment), names the owner tools, and says the final answer is delivered as the result. No task prompt is passed on the command line. The settings register `hook rewake` on `SessionStart` (asyncRewake, 3600 s), and `hook stop` (synchronous, 30 s) then `hook rewake` (asyncRewake) on `Stop`; the MCP config names one server, `pelegate`, running `pelegate mcp`. The `--session-id` uuid must be the one the owner reserved in the bootstrap record (`childSessionId`); a mismatch fails startup with the cause.

The folder-trust requirement. Claude Code shows a trust dialog in a never-trusted working directory, and nothing can pre-answer it without editing the user's Claude Code configuration. Run `claude` once in the child's working directory and accept the dialog before delegating there. Pelegate fails a launch that is stuck at the dialog as `launch_failed` (the owner side detects it).

How the pieces talk. Claude Code starts the MCP server, the hooks and the session as separate processes, so the child runtime (in the `pelegate mcp` process, which lives as long as the session) and the hooks exchange two file queues inside the child's mailbox directory (`packages/pelegate/src/adapters/claude-queue.ts`):

- `claude-injections/`: when the runtime injects a request, steer or reply, `ClaudeChildSession.sendUserMessage` writes `{ text, mode, at }` here (atomic write, mode 0600 in a 0700 directory, names `<seq>-<uuid>.json` read in sequence order). In child mode `hook rewake` watches this queue, not the peer inbox: when entries exist it claims all of them (an atomic rename out of the queue, so the parallel `hook stop` cannot deliver the same entry), prints them on stderr (after the `WAKE_NOTICE` line) joined by a blank line, then deletes them and exits 2. A failed print puts the claims back, so a message is repeated, never lost; a hard kill between claim and print would lose it (`<name>.claimed-*` stays in the directory). Every other outcome (timeout, another watch armed, a failure) exits 0 with at most one line of cause and action. The first request arrives because `SessionStart` arms the hook while the runtime's start injects it. The first wake is held until the MCP server has answered `tools/list` (it writes `claude-tools-listed` in the mailbox, cleared when a server process opens), up to 20 s, plus a 500 ms settle, because a first turn that starts before Claude Code has the tool list has no `notify_owner` to call (`TODO(#73)`).
- `claude-settled/`: `hook stop` reads the Stop payload and writes `{ finalText: last_assistant_message, sessionId, transcriptPath, stopHookActive, at }` here and exits 0 (a failure is one stderr line with cause and action), except that it prints a block decision instead of recording a settle when injections are queued (see Known limits). The adapter polls this queue (every 250 ms), reports each event to the runtime as a settle, and removes it. The runtime then writes the `result` record: `completed` with the final text, or `failed` with `empty_result` when the text is empty or the payload had none. A final text over 2 MiB is cut by the hook with a note, so the file stays under the queue's 16 MiB cap.
- `stop_hook_active`. The flag is recorded but does not change the decision: this hook blocks a stop only to deliver queued injections (and records nothing then), so a payload that says Claude is continuing because of a Stop hook means another hook blocked, and this turn really ended. Skipping it would lose the result for good.
- Opening the adapter empties the injection queue only (entries from an earlier process are not this run's; the runtime re-injects every unprocessed record itself). Settled events are kept: a Stop hook that wrote while Claude Code restarted the MCP server is delivered, and a leftover the runtime does not expect is ignored (no active request). A settle listener that throws leaves the event queued for a retry, up to 5 polls, then drops it with an error. The rewake single-instance lock is keyed on the child's mailbox, so a new session id after `/clear` cannot arm a second watch on the same queue. The MCP process closes the runtime once on SIGTERM, SIGINT or a stdout write error (EPIPE, reported with cause and action), then exits 0. They are removed with the mailbox. `PELEGATE_MAILBOX` comes from the environment, so before use it must be a plain directory (not a symlink) directly under `<data root>/mailboxes`; anything else is refused with cause and action.

Child-mode MCP tools. `pelegate mcp` serves `await_owner`, `notify_owner`, `attach_handoff` and `whoami`; the peer tools are hidden. The tools receive the real `ChildRuntime`, so a `notify_owner` writes an `ownerMessage` record and an `await_owner` writes an `ask` record, as in pi. There are no owner tools, so a Claude Code child cannot delegate onward (`TODO(#76)`).

Known limits:

- Interrupt: Claude Code's `Stop` hook does not run on an interrupt, so `abort()` reports the turn as an aborted settle itself. hc's interrupt does land ("Interrupted"), but no `hook rewake` is armed afterwards and pelegate does not type into terminals, so the owner's continuation text cannot be delivered: `sendUserMessage` refuses it with cause and action, the runtime retries and then finishes the request as `interrupted`, and the owner receives that result within seconds. The child is idle at its prompt; send a new request, or run `hc attach` on its terminal and type (`TODO(#71)`).
- A steer or reply that arrives while a turn runs is delivered as `hook stop`'s block decision: when the injection queue is non-empty at `Stop`, the hook claims the entries, prints `{"decision":"block","reason":<queued texts>}` on stdout with a synchronous write (a closed pipe fails before anything is deleted and the entries are put back), deletes them, and records no settle, so Claude continues with the text and the turn that follows settles the request. Claude Code's hooks reference caps stop continuations: "after stop hooks have continued the turn eight times in a row, Claude Code overrides the next block and ends the turn" (reset when Claude calls a tool). The hook counts blocks in `claude-stop-blocks` in the mailbox (while `stop_hook_active` is true) and after seven records the settle instead, leaving the text queued for the next wake. A text that arrives after the Stop check and before the re-armed `hook rewake` reads the queue (the hooks' start-up time, tens to hundreds of milliseconds) is woken after the result was written; its settle is ignored by the runtime.
- After 55 idle minutes the armed `hook rewake` times out and nothing re-arms until the next `Stop`.
- No model echo, usage, context usage or session file: the MCP server is not told them, so the owner sees none and the startup model assertion is skipped (`TODO(#74)`). The context-retired marker is not written (`TODO(#75)`).
- The final text is Claude Code's `last_assistant_message` for the last turn only.

## FreeHand as an owner (experimental)

`pelegate freehand` makes an interactive [FreeHand](https://github.com/microsoft/freehand) session an owner of delegated agents and a peer. FreeHand's own terminal UI cannot take outside input (its web controller refuses messages while the terminal UI owns a session, and it reads no inbox), so the launcher inverts the arrangement: it starts `freehand web --json --no-open` itself, owns the session through FreeHand's web API, and its terminal is a thin line-mode client of that session.

Run it inside an hc terminal, in the folder FreeHand should work in. FreeHand must be configured (provider and model in `$FREEHAND_HOME/config.json`; `FREEHAND_HOME` defaults to `~/.freehand`) and reachable as `launch.freehandCommand`. Type a line and press Enter; Ctrl-C interrupts the running turn, and a second Ctrl-C, `/quit` or Ctrl-D exits.

```sh
pelegate freehand --agents-md   # first run: also teach the model the owner tools
pelegate freehand --trust       # skip the trust question (scripts)
```

### How a message reaches the model

The launcher hosts the same owner runtime as a Claude Code owner, in its own process, with a FreeHand notifier. A child's result, an ask or a `pelegate message` from another process becomes text POSTed to the session's message endpoint in steer mode: an idle session starts a turn, a busy one reads it at its next model step. The text carries pelegate's `<pelegate from=... kind=...>` envelope, which states that it is a relayed notice and not a user approval.

Delivery is at-least-once. An owner notice is marked delivered in its mailbox only after the endpoint answers 2xx; until then the record stays unprocessed and a restarted launcher delivers it. A peer message is written to a durable outbox before the peer service marks it processed, and the file is deleted after the 2xx. A refusal that retrying can fix (session open in another FreeHand window, a 5xx, a network failure) is retried with a delay that doubles from `launch.freehandOwnerRetryMinMs` to `launch.freehandOwnerRetryMaxMs`, and reported once with its cause and action. A rejected token or a vanished session stops the launcher; nothing is lost, because the notices stay where they were. The one duplicate window is a launcher killed after the 2xx and before its two local file operations (the processed mark or the outbox delete): the model then sees the same notice twice, each copy in its own envelope.

The last hop is FreeHand's own authenticated input API, on loopback, with a token the launcher created; nothing is ever typed into a terminal. The launcher keeps FreeHand's address and token in memory only and never prints them, logs them or writes them to a file; it refuses any server address that is not 127.0.0.1 or ::1.

### Identity

The owner's session id (also its scope and peer id) is stored in `<data root>/freehand-owner/<key>/state.json` (0600), where the key hashes the real paths of `FREEHAND_HOME` and the work folder. A restart in the same home and folder is the same owner, so children started before a crash still report to it, and the saved FreeHand conversation is resumed (a new one is created, with a note, when it no longer exists). A lock refuses a second launcher for the same state. A launcher killed with SIGKILL leaves its FreeHand server running (it cannot be told to stop); the next start creates a new server and the old one is yours to end.

### The model's tools

FreeHand has one `bash` tool, so the owner tools reach the model as `pelegate tool <name> --json -` ("Owner tools from bash"). The launcher serves them over a Unix socket and gives FreeHand an explicit environment: `FREEHAND_HOME`, `PI_CODING_AGENT_DIR` and `PELEGATE_DATA_DIR` set from what the launcher resolved (never inherited), the socket and its token, the names in `launch.envPassthrough` (provider keys, as for a child), and a `PATH` whose first entry holds a `pelegate` script that runs this build. `PELEGATE_*` and `HC_*` variables of the launcher are not passed.

`--agents-md` writes a short block, between `pelegate:begin` and `pelegate:end` markers, into `$FREEHAND_HOME/AGENTS.md`: how to call the tools (with a worked example whose JSON holds apostrophes, passed through a quoted heredoc) and how to read a relayed notice. Re-running replaces the block in place; `--no-agents-md` removes it and exits; the rest of the file is untouched and its mode is kept. FreeHand reads `AGENTS.md` at the start of a session, so a conversation that already exists does not see a block written later. Instructions are never written unless asked.

### Trust

FreeHand loads a folder's `AGENTS.md` and skills only when the folder is trusted. When FreeHand has not decided, the launcher asks `Trust the files in <folder>? [y/N]` (default no); `--trust` answers yes without asking, and with no terminal to ask on the folder is treated as untrusted. FreeHand remembers the answer in its own settings. Project-local pelegate definitions are not loaded by this launcher.

### Limits

- Experimental: FreeHand's web API is the web page's private API and may change between releases.
- A launcher killed with SIGKILL leaves FreeHand's server behind (see Identity).
- If someone opens the same session in FreeHand's own terminal UI, deliveries during its turns are refused (HTTP 409) and retried.
- Requests are made to FreeHand's loopback server only; the launcher has no network features of its own.

## FreeHand as a delegated child (experimental)

A pi owner (or a Claude Code owner) can launch [FreeHand](https://github.com/microsoft/freehand) as a delegated child with a definition that says `harness: freehand`. The result arrives as `result:<label>#N`, as for a pi child. FreeHand is a harness with one `bash` tool, no extension API and no way to take a message mid-turn in headless mode, so the child is a pelegate driver, not FreeHand itself: the process in the child's `hc` terminal is `pelegate freehand-child` (an internal command, not in the command table above), which hosts the same `ChildRuntime` as a pi child (`packages/pelegate/src/cli/freehand-main.ts`) over a `FreehandChildSession` (`packages/pelegate/src/adapters/freehand-child-session.ts`) and runs `freehand [--resume ID] --model M -p - --json` once per turn (`freehand-process.ts`). The task is written to FreeHand's stdin, never argv.

Launch contract (written by the owner). `node main.ts freehand-child --freehand <absolute freehand path> --session-id <uuid> [--model m] [--append-system-prompt <definition body>]`, inside the clean-environment wrapper. The `freehand` executable is `launch.freehandCommand`. The child keeps `PATH`, `HOME` and `FREEHAND_*` from the owner beyond `launch.envPassthrough`. Provider setup comes from the owner's `FREEHAND_HOME`: the driver copies only `config.json` from it into `<mailbox>/freehand-home` and runs FreeHand with `FREEHAND_HOME` set to that directory, so sessions never mix between children and the mailbox's removal removes them. FreeHand runs without the `PELEGATE_*` and `HC_*` variables. A local engine needs `provider: openai-chat`, `api_base`, `model` and `auth: none` in that `config.json` (FreeHand `docs/config.md`).

- Result: the `result` event's `summary` is the final text; exit 0 with status `done` is `completed`; any other status, exit code or a missing `result` event is `failed` with FreeHand's reason and an action. Model and cumulative usage come from the same event; there is no context percentage or session file.
- Steer and reply: queued while a turn runs and delivered as the next `--resume` run, which starts before the request settles.
- Interrupt: `abort()` sends one SIGINT to the process the driver spawned (its own process group, so a terminal Ctrl-C reaches only the driver). FreeHand exits 130 and kills its running command; that settles as aborted, so `interrupt_agent`'s text continues the assignment, and a Ctrl-C at the terminal (no interrupt record) ends the request as `interrupted`. `hc`'s own interrupt key (Escape) does not reach FreeHand: it lands in the terminal's input and only the mailbox path interrupts.
- Status: FreeHand prints no status report, so the driver prints `ESC ] 7501 ; state=working|idle : app=freehand ESC \` when stdout is a terminal. `hc` ingests it without a handshake (observed on hc 0.1.23); the mailbox lifecycle stays primary.
- Not available: native tools (owner tools reach the shell as commands, see "Owner tools from the shell" below), onward delegation, `resume_agent`, `read_agent_transcript`, context usage. FreeHand has no sandbox or approval step; the child runs commands as the user.
- Compatibility: a FreeHand child's `state.json` carries a `harness` field (a pi or Claude child's does not). A build that does not know the field rejects that state file as corrupt, so its scan, recovery, status and stop hide or fail the mailbox. An experimental FreeHand child needs this branch's build in every process that reads its mailbox (owner, child, any other pelegate on the same data root).
- A driver killed with SIGKILL no longer leaves FreeHand running (see "Ending FreeHand when its driver dies" below).

### Owner tools from the shell

FreeHand cannot take native tools, so `notify_owner`, `await_owner` and `attach_handoff` are commands the model runs with its `bash` tool. The first prompt names them, with the driver's own absolute `node` and `main.ts` as the prefix:

- `child notify "<message>" [--file <path>]...` is `notify_owner`: a progress note, the child keeps working.
- `child ask "<question>" [--file <path>]...` is `await_owner`. After it succeeds the model makes no further tool call and ends its turn with a one-line reply. The ask goes to the owner and the run's end does not finish the request (`awaiting-owner`); the owner's `reply_agent` text arrives as the next `--resume` run.
- `child attach <result:label#n>...` is `attach_handoff`; no refs clears the selection.

The command prints the tool's own text (exit 0), or its error text on stderr (exit 2: a tool error, no driver answer; exit 64: bad arguments). Like `freehand-child` it is internal and not in the command table.

How it works. The shell process cannot host the runtime (one process claims one assignment) and the mailbox is the only transport, so it hands the call to the driver through two file queues in the child's own mailbox (`packages/pelegate/src/adapters/freehand-calls.ts`): the CLI writes `freehand-calls/requests/<seq>-<uuid>.json` and polls `freehand-calls/answers/`; the driver runs the real tool (the same definitions the Claude child's MCP server serves, through `mcpTools`, so the records, validation and errors are the same as for a pi child) and writes the answer. The driver is the only process that touches the assignment.

Safety. FreeHand's environment keeps dropping `PELEGATE_*` and `HC_*`, with two exceptions: `PELEGATE_CALLS_DIR` (the queue directory) and `PELEGATE_CALLS_RUN` (the child's run id). The CLI refuses a queue that is not a real, user-owned, mode-0700 directory. The driver refuses a request with another run id or a tool other than the three, drops one whose caller already gave up (the request carries an expiry), removes a request before running it (at most once), and empties leftover requests and answers of an earlier driver at start. With no answer within the wait the CLI withdraws its request: if the request was still queued it says nothing was sent; if the driver had already taken it, it says the outcome is unknown and tells the model not to repeat the call. A call that finishes after its caller gave up leaves no answer file behind. Limits: any process of the same user can write to the queue, as it could already run commands in the child's shell.

Observed with a local Qwen3-8B (scripted owner, five repeats of "ask which colour, wait, run `echo <colour>`"): 4 of 5 completed with the owner's answer, in 2.2 to 2.7 s; a first wording of the instructions scored 4 of 5 and a second 3 of 5. Failures were the model's: running a bare `ask`, echoing the example reply as a command and looping until FreeHand's turn limit, or claiming the commands do not exist. Smaller models need the full command in the task text.

### FreeHand command policy (best effort, not a sandbox)

By default a FreeHand child gets a command policy: a `pre_bash` hook in its isolated `config.json` that refuses two kinds of command before FreeHand runs them. Writes outside the child's working directory and the system temp dir are refused, and so are network tools. The policy is best effort and is not a sandbox. It reads the shell text of each command and nothing else, so it cannot see what a script, an interpreter, a symlink or an expansion it cannot resolve does, and a determined model can get around it. For real isolation run the child in a container or a throwaway VM; the policy only stops a small model from doing the obvious thing by accident.

What FreeHand provides (FreeHand `hooks.py`, `runtime/agent.py`, checked against FreeHand 0.1.5): `hooks.pre_bash` in `config.json` is a string, an object `{command, timeout_s}` or a list of them. FreeHand runs each hook command through a shell (`shell=True`) in the working directory, with a JSON event on stdin: `event`, `session`, `cwd`, `command`. A non-zero exit refuses the command, and the hook's stderr (stdout when stderr is empty), cut to 1000 characters, goes back to the model as `bash: blocked by hook: <reason>`; a timeout or a hook that cannot start also refuses. The timeout defaults to 15 s (at most 120 s); the policy hook sets 10 s. The command itself then runs as `bash -lc <command>` in the configured work directory; the policy assumes that is the driver's working directory, which holds unless the owner's `config.json` sets `workdir`.

Definition field. `freehandPolicy` in the frontmatter of a `harness: freehand` definition (an error for other harnesses): omitted or `default` keeps both rules; `off` turns both off; or a list lifts one rule at a time, `allow-network` and `allow-writes`, for example `freehandPolicy: [allow-network]`. A nested mapping is not used because the CLI's small frontmatter parser reads only scalars and lists. The driver gets `--policy-network deny|allow` and `--policy-writes confine|allow` in its argv and installs the hook only when a rule is on. The hook is the internal command `pelegate freehand-policy` (not in the command table), added to the front of `hooks.pre_bash`; the owner's own `pre_bash` entries and every other key of their `config.json` are kept and run after it. A template `config.json` that is not a JSON object cannot take the hook, so the child fails to start with a message naming the file; the action is to fix it or set `freehandPolicy: off`. Any problem inside the hook (unreadable event, bad arguments, an evaluation error, nesting deeper than eight levels) refuses the command, so it never fails open.

What the owner sees. Each refusal is appended as a JSON line to `<mailbox>/freehand-home/policy-refusals.jsonl` (time, rule, reason, the command cut to 300 characters). When the assignment settles, the driver adds one note to the result text, `[pelegate policy: N commands were refused during this assignment and did not run: ...]`, naming up to five of them. The mailbox is the only transport. The model gets the cause and an action: write under the working directory or the temp dir, or say in its final answer what it could not do.

What it catches, with reads allowed anywhere:

- Writes: redirections (`>`, `>>`, `>|`, `2>`, `&>`; `/dev/null` and the standard descriptors are fine), `tee`, `cp`, `mv` (sources too), `install`, `ln`, `rsync` (local), `rm`, `rmdir`, `touch`, `mkdir`, `truncate`, `chmod`, `chown`, `chgrp`, `dd of=`, `sed -i`, `perl -i`, `tar` (`-C` when extracting, `-f` when creating), `unzip -d`, `zip`, `gzip` and friends, `patch`, `git clone` and `git init` destinations, `find -delete`. Targets are resolved against the working directory, `~`, `$HOME`, `$TMPDIR`, variables the same command string set earlier, `..`, and `cd` earlier in the string. A target with a glob or a variable the policy cannot resolve is checked up to its last resolvable directory; one that starts with an unresolvable part, or has `..` after it, is refused. Allowed roots are the working directory (and its real path) and the temp dirs.
- Nesting: pipelines, `&&`, `||`, `;`, newlines, subshells, `$(...)`, backticks, process substitution, `sh -c`/`bash -c`, `eval` of literal text, here-document bodies (skipped), and the wrappers `env`, `nohup`, `time`, `timeout`, `nice`, `xargs`, `command`, `exec`, `sudo`/`doas` (with writes confined, `sudo`, `doas`, `su` and `pkexec` are refused outright because the policy cannot check what runs with other privileges), and `find -exec`.
- Network: `curl`, `wget`, `nc`, `ncat`, `netcat`, `socat`, `ssh`, `scp`, `sftp`, `telnet`, `ftp`, `tftp`, `lftp`, `aria2c`, `http`, `https`, `xh`, `nmap`, `rsync` to a remote, `git clone` from a URL, `git fetch`/`pull`/`push`/`ls-remote` (which name a remote the text cannot resolve), and installs or downloads through `pip`, `pipx`, `uv pip|add|sync`, `poetry`, `npm`, `pnpm`, `yarn`, `bun`, `npx`, `cargo install|fetch|add|update`, `go get|install`, `gem`, `apt`, `apt-get`, `dnf`, `yum`, `brew`, `docker`/`podman pull|push|login`.

What it cannot catch (each is a test in `freehand-policy.test.ts` that asserts the command is allowed): anything an interpreter does (`python -c`, `node -e`, `perl -e`, `ruby -e`), a script or a `make` target that writes or fetches, a write through a symlink or a hard link, a variable or `cd` target that is only known at run time (the policy reasons about literal text and simple assignments), `git -C <dir>` or other tools that name a directory elsewhere, a server started inside the working directory, and any network access through a tool not on the list (for example `python -m http.server` or a library call). Command names are matched as written, so a renamed or copied binary is not recognized. Treat a passing command as "not obviously out of bounds", never as "safe".

### Stopping a FreeHand child

`stop_agent`, closing on result and orphan cleanup do not send `terminal.interrupt` to a FreeHand child and do not wait `delegation.stopGraceMs`: `hc` would send Escape, which FreeHand ignores (it only costs the 10 s watch). They go straight to SIGTERM after the run-id check (`delegation.stopTasksGraceMs`), and the driver ends its running FreeHand on SIGTERM and exits. The agent state records the harness at launch (`harness`), so the choice does not depend on the definition file still existing; a state without it, or with an unknown harness, is stopped as before (interrupt, grace, SIGTERM, kill). The list of such harnesses is `core/harness-facts.ts`.

### Ending FreeHand when its driver dies

FreeHand runs detached, in its own process group, so a terminal Ctrl-C reaches only the driver; the cost is that nothing ends FreeHand, or the command it runs, if the driver is killed with SIGKILL or crashes. The driver therefore starts one small guard process (`pelegate freehand-guard`, internal) at startup, in its own session so it outlives the driver, with a pipe only the driver writes to. The driver reports each run's process group and its end over the pipe. When the pipe closes (the driver is gone, by any cause) and a run is still recorded, the guard ends that group: SIGINT, then SIGTERM, then SIGKILL, each given `launch.freehandGuardGraceMs` to work, and exits. With no recorded run (a clean exit) it just exits. Its actions and refusals are appended to `freehand-guard.log` in the child's mailbox.

Identity. The guard signals only the group the driver recorded and proves it first. Every run carries a random token in FreeHand's environment (`PELEGATE_FREEHAND_RUN`, the one `PELEGATE_*` name FreeHand sees), and the guard reads it from `/proc/<pid>/environ` of the group leader (its pid is the group id) before signalling. A reused pid fails the check and nothing is signalled. If the leader has exited but the group still has members, the group id cannot have been given to anyone else, so the group is still the run's. Linux only, like `process-signal.ts`; elsewhere nothing is signalled and the log says why. The guard cannot help when the driver is killed in the instant between spawning FreeHand and the report reaching the guard, and a guard that itself dies early is reported to the driver's log. If the guard cannot be started, the driver says so and runs unguarded. The proof is taken again before each escalation (SIGINT, SIGTERM, SIGKILL), so a leader that exits and whose pid is reused during a grace period is never signalled; a leader whose environment is empty (a zombie its parent has not reaped) cannot be proven and is refused with the cause and the action in the guard log.

A Claude Code session can delegate to pi children and to Claude children, and be woken when their results, asks and notices arrive. `pelegate mcp` outside a delegated child (no `PELEGATE_CHILD`) is the owner: it serves the owner tools (`delegate_agent`, `resume_agent`, `steer_agent`, `interrupt_agent`, `reply_agent`, `stop_agent`, `inspect_agent`, `read_agent_transcript`, `read_evidence`, `list_agents`) with `whoami`, `list_peers` and `message_peer`, gated exactly as the pi owner gates them (`enabled` and the schema functions over the settings and the owner scope). Names carry no prefix, so Claude Code shows them as `mcp__pelegate__<tool>`. The composition is `packages/pelegate/src/cli/owner-main.ts`; it builds the same `OwnerSide` (`packages/pelegate/src/runtime/owner-side.ts`, extracted from the pi owner root so neither side imports the other's host) over the same stores: the delegation, messaging (with the owner watcher), inspection, status-tracker, recovery and retention services.

Setup, from a checkout, inside an `hc` terminal:

```sh
claude mcp add pelegate -- node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts mcp
node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts hook settings > /tmp/pelegate-hook.json
claude --settings /tmp/pelegate-hook.json --allowedTools 'mcp__pelegate__*'
```

`hook mcp-config` prints the same server as an `mcpServers` object with the absolute node and `main.ts` paths, for `--mcp-config` or a `.mcp.json`. `hook settings` is the hook half and is unchanged: it registers `hook rewake` on `SessionStart` and `Stop`. Without the hooks the owner tools work but nothing wakes the session; results are then read with `inspect_agent` or `list_agents`.

Identity. The owner's session id and scope id are the Claude session id (`CLAUDE_CODE_SESSION_ID`, or `PELEGATE_CLI_SESSION_ID`), its depth is 0 and its terminal is `HC_TERMINAL_ID`, as for the other commands. Its children inherit that scope through `PELEGATE_SCOPE`. The MCP server process lives as long as the Claude session. It runs recovery once at start, then the status tracker, the owner watcher and retention, and stops them in reverse when stdin closes or on SIGTERM or SIGINT (the order of the pi owner's `session_start` and `session_shutdown`).

What wakes it. An MCP server cannot start a turn, so the owner's `Notifier` is `ClaudeOwnerNotifier` (`packages/pelegate/src/adapters/claude-owner-notifier.ts`): it writes each owner notice's text to a wake queue, `<data root>/owner-wake/<sha256 of the queue key>/`, where the key is the `hc` terminal id plus the `hc` socket path (`terminal:<socket>:<id>`, since terminal ids repeat across cores sharing a data root) when the owner runs inside a terminal and the session id (`session:<id>`) otherwise (`ownerWakeKey`), using the same atomic file queue as a child's injections, and reports delivery to the owner watcher only after the file is durable (so the watcher marks a mailbox record processed only then; a failed write reports failure and the watcher retries). `pelegate hook rewake`, outside child mode, then waits on both the peer inbox and the wake queue. Whichever has content first is printed to stderr, then marked processed (peer message) or removed (queue entries), and the hook exits 2, which wakes an idle session or interrupts a busy one between tool calls. Entries are printed before they are removed, so a failure in between repeats a notice and never loses one. Every other outcome exits 0, and the per-session guard keeps one watch per session. The wake queue is read even when peers are unavailable; the peer problem is then reported only if nothing arrives. Coalescing of bursts stays the service's (`CoalescingNotifier`), so a burst of results is one queue entry and one wake.

Notices with `wake: false` (progress and informational notices) are queued but do not wake the session alone: they are printed together with the next waking notice, in order, and otherwise wait. This follows the pi notifier, where such a notice does not start a turn, and avoids spending a Claude turn on text that needs no answer.

Definitions and settings. Definitions come from the neutral source: the bundled `packages/pelegate/src/definitions/agents`, `<agent dir>/agents` and `<agent dir>/pelegate/agents`. Project-local definitions (`<cwd>/.pi/pelegate/agents`) and the project's `.pi/settings.json` are not loaded unless `PELEGATE_CLI_PROJECT_TRUSTED=1` is in the environment of `pelegate mcp` (the CLI has no trust prompt; `TODO(#77)`). A Claude owner has no model to inherit, so a child gets no `--model` unless its definition or a permitted override sets one. Skills a pi definition lists resolve from `<agent dir>/skills` and, in a trusted project, `<cwd>/.pi/skills`, by pi's naming and precedence (`design.md`, section on definitions); a Claude definition cannot list skills.

Children. A pi child is launched as for a pi owner: pi's absolute path from `launch.piCommand`, `--extension` pointing at the pi extension (`@jszaday/pi-pelegate`'s `src/index.ts`) when the CLI can resolve that package next to itself, and omitted otherwise, in which case the child relies on pi's own configuration to load the extension. A Claude child (`harness: claude` in the definition) is launched by the same code path, with the owner's `process.execPath` and `packages/pelegate/src/cli/main.ts` in its hooks and MCP config; pi is not needed for it.

Known limits:

- No status widget, owner model or usage in Claude Code (`TODO(#79)`); read status with `list_agents` and `inspect_agent`.
- `read_agent_transcript` and `resume_agent` of a Claude child are unavailable, as for any Claude child (`TODO(#67)`, `TODO(#74)`). The owner has no session file (`whoami` shows none).
- After `/clear` the hook sees a new session id while the MCP server keeps the one it was spawned with. The wake queue is therefore keyed by the terminal both share, so child results still wake the cleared session. Decision: Claude Code's `SessionStart` payload for `source: "clear"` carries the new `session_id` and no previous id, so the hook cannot derive the server's id; a key both sides can compute beats a pointer file (no new state, no stale pointer to reconcile). Outside `hc` there is no terminal, the key falls back to the session id and a `/clear` still strands notices until the server restarts (`/mcp`). Reopen if a payload gains the previous session id, if one terminal ever hosts two live Claude sessions, or if owners outside `hc` need `/clear`. Notices queued by a dead session in the same terminal are delivered to the next one there. Because the old and the new session's hooks can both reach the one queue, only the hook holding a per-queue guard (a process lock `wake:<key>`) reads it; the other still serves its peer inbox. Notices queued before this keying, under the plain session-id directory, are not read after an upgrade (they wait for `TODO(#78)`). Observed live (Claude Code with `--model haiku`, one `/clear`): the old session's armed `hook rewake` survives `/clear` and the new session arms a second one; the survivor holds the wake guard, consumes a queued notice and exits 2, and that wake reaches the post-`/clear` conversation, so nothing is stranded. The peer inbox still follows the session id (`TODO(#65)`).
- One wake carries every queued entry, but a second burst waits for the next arm (after the turn ends, at `Stop`); after 55 idle minutes nothing re-arms until the next `Stop`, as for peers.
- Wake queues of keys that never return (sessions outside `hc`, terminals that are gone) are not collected (`TODO(#78)`); keying by terminal means a `/clear` no longer adds a directory.
- Tool descriptions still say "pi session" (`TODO(#64)`).

## Claude Code integration

Two pieces make a Claude Code session a full peer and owner: the MCP server above (outbound and inspection) and the `asyncRewake` hook below (inbound, for peer messages and, in owner mode, for the owner wake queue). Run Claude Code inside an `hc` terminal.

`pelegate hook settings` prints a settings JSON that registers `pelegate hook rewake` on `SessionStart` and `Stop`, with `asyncRewake: true` and a 3600 s timeout. Its command uses the absolute path of the node that ran it and of `main.ts`, because the hook's `PATH` has no `node`. Use it per launch:

```sh
node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts hook settings > /tmp/pelegate-hook.json
claude --settings /tmp/pelegate-hook.json
```

or merge its `hooks` into `~/.claude/settings.json` (or a project's `.claude/settings.json`) to arm every session. Hooks are fixed when a session launches: an already running session needs a restart to get them. Add the MCP server with `claude mcp add pelegate -- node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts mcp` so the session can also reply.

How it works. `hook rewake` reads the hook's stdin JSON for the session id (falling back to `PELEGATE_CLI_SESSION_ID`, then `CLAUDE_CODE_SESSION_ID`, in the same order as every other command: an explicit override wins), labels the terminal as that peer and waits for one message, like `watch`. On a delivery it prints the envelope on stderr and exits 2, which wakes an idle session or interrupts a busy one between tool calls. The envelope is written to stderr before the message is marked processed, so a failed write or a killed hook leaves it in the inbox for the next arm (at-least-once). Every other outcome exits 0: timeout (default 55 minutes, under the hook's 3600 s) and another watch already armed are silent; peers unavailable, a missing or malformed session id, a bad argument, a lock that cannot be verified and any other failure print one line with cause and action on stderr, which Claude Code shows only in debug logs. It never exits 2 without a message, and never exits 64 or 1. A second queued message is refused without any stderr output and waits for the next arm. `Stop` re-arms after each wake, since a watch ends after one message.

A single-instance guard per session id (a process lock under `<data root>/locks/`, reusing `packages/pelegate/src/store/lock.ts`) keeps at most one watch per session: `SessionStart` and `Stop` can fire close together, and a second watch would race the first for the label. The lock names its owner's pid, so a killed watch (hook timeout, session exit) is reclaimed by the next arm.

Known limits:

- One message per wake. A second message stays in the inbox and is delivered on the next arm (at-least-once), which `Stop` provides after the first wake's turn ends.
- Between a watch ending and the next arm (about a second) no watch is running, but `hook rewake` leaves the terminal's `pelegate.peer*` labels in place, so a sender still resolves the session and the message waits in the inbox for the next arm. The labels are removed only by a plain `watch`; a label on a finished terminal is ignored by `peers`, and a session that ends while its terminal stays live leaves a stale label until that terminal finishes.
- After 55 idle minutes the watch times out and nothing re-arms until the next `Stop`, so a session idle longer than that stops waking until it is prompted once.
- `/clear` starts a new session id (`SessionStart` with source `clear`), so messages sent to the old id stay in its inbox; the old session's watch lingers until it times out. See `TODO(#65)`.
- Hooks are fixed at launch (above), and `hook rewake` needs `hc` and `peers.enabled` like every peer command.

### Reuse blockers

What the MCP adapter (`packages/pelegate/src/cli/mcp-tools.ts`) could not take from the extension as is, recorded as evidence for a runtime split:

- Argument validation is done by pi before `execute`; `ToolDef.execute` trusts its params. The adapter re-validates with typebox `Value.Check`, so its layer is the only CLI layer allowed to import typebox.
- `ToolContext` demands all four owner services; the CLI builds only the peer service, so the adapter passes throwing placeholders for the rest.
- `ToolContext` and `SelfIdentity` are pi-session-shaped: `identity.sessionId` is called the "pi session id" in `whoami` output, and `scope`, `scopeId` and `depth` are filled with owner defaults.
- Descriptions and guidance (`PEER_GUIDANCE`) say "pi sessions" and promise automatic delivery (`TODO(#64)`); `promptSnippet` and `promptGuidelines` have no MCP counterpart and are not sent.
- Service errors carry pi actions (`TODO(#62)`).
- The `enabled` gates and a parameters function need a `GateInput` the adapter builds from settings and a fixed owner scope.

## Layout

`packages/pelegate/src/cli/main.ts` is the composition root and the only file that reads `process.env` or constructs concrete classes (layer `cli-root`); `PELEGATE_CLI_PROJECT_TRUSTED` is read only there. `commands.ts` (the command table: the single source for parsing, help and the generated reference above), `args.ts` (parsing against it), `help.ts` (help text and the generated reference), `config.ts` (agent dir, session id, name), `hook.ts` (hook stdin payload, settings JSON and the exit-code guards), `child-hook.ts` (the delegated child's two hooks over injected queues), `format.ts` (output), `notifier.ts` (the one-message notifier, which prints the message before it counts as delivered), `run.ts` (command orchestration over the `PeerService` port) and `mcp.ts` (the protocol server, generic over the tools it is given) are pure modules in layer `cli`, which may import only `ports/` and `settings/`; `mcp-tools.ts` is its own layer (`cli-mcp-tools`) that may also import `tools/`, `child-tools/` and `presentation/` and typebox; `child-main.ts` is the delegated child's composition (`cli-child-root`: it builds the runtime from injected dependencies and never reads `process.env`), `owner-main.ts` is the Claude owner's (`cli-owner-root`, same rule; it builds `OwnerSide` from `runtime/owner-side.ts`), and `packages/pelegate/src/adapters/claude-queue.ts`, `claude-child-session.ts` and `claude-owner-notifier.ts` form the `claude-adapters` layer (no pi, store helpers allowed); the rules are in `scripts/layers.config.ts`.
