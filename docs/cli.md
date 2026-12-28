# pelegate CLI

`pelegate` is a command-line client for the peer messaging runtime: it finds the other live pi sessions in the same herdr-core (`hc`), messages them, and waits for a reply. It builds the same `PeerServiceImpl`, `FileMailboxStore` and `hc` client the extension uses, with a stdout notifier in place of pi's, and never imports pi. Run it from a terminal inside `hc`; outside `hc` every peer command fails with `peers_unavailable`.

Install it with `npm install --global @jszaday/pelegate` and run `pelegate <command>`. The published package ships compiled JavaScript (`dist/`), so it runs from an installed copy. From a checkout (`npm ci` first) it runs the TypeScript directly with node 22.19 or later: `node packages/pelegate/src/cli/main.ts <command>`; Node does not strip types under `node_modules`, which is why only the packed tarball is built (`docs/design.md`, section 2.1.1). The CLI and the Claude Code commands in it are new and the Claude Code integration is experimental.

## Commands

Run `pelegate --help` for the list and `pelegate help <command>` (or `pelegate <command> --help`) for a command's page. The reference below is generated from the command table in `packages/pelegate/src/cli/commands.ts`, which also drives the parser and the help text; run `npm run docs:cli` after changing the table.

Output is JSON by default (the service outcome, `{ "ok": true, "value": ... }` or `{ "ok": false, "error": ... }`, on stdout). `--text` selects human text: results on stdout, errors on stderr as cause, `Action:` line and code; it is accepted anywhere before a bare `--`, except that after `message <peer>` every word is text. Usage errors are always plain text on stderr with exit code 64. For `watch`, JSON mode prints `{ kind, from, content, details }` and text mode prints the envelope text alone. Status lines (`watching as ...`) go to stderr.

`-h` or `--help` anywhere before a bare `--` shows the help of the command resolved so far, so `pelegate message --help x y` shows help instead of messaging "x y"; to send the text `-h`, pass `--` before the peer. The hooks keep their contract when run by Claude Code: `hook rewake`, `hook prompt` and `hook stop` never exit nonzero except `hook rewake`'s 2 for a delivery, even on a bad option, and `hook rewake --help` run by hand prints help and exits 0.

<!-- generated:commands -->
<!-- Generated from packages/pelegate/src/cli/commands.ts by `npm run docs:cli`; do not edit by hand. -->

Options valid for every command: `-h` or `--help` shows help (also after any command), `-V` or `--version` prints the version, and `--text` selects human-readable output where the command has it. Unknown options exit 64.

Exit codes: 0 success; 2 service failure; 3 watch timed out; 64 usage or configuration error.

### Environment

- `PELEGATE_CLI_SESSION_ID`: Session id, which is the peer id others address. Else CLAUDE_CODE_SESSION_ID.
- `COLUMNS`: Set by Claude Code: the width of the terminal.
- `CLAUDE_CODE_SESSION_ID`: Session id Claude Code sets; used when PELEGATE_CLI_SESSION_ID is unset.
- `PELEGATE_CLI_NAME`: Display name (default: \<host>-\<terminal id>).
- `PELEGATE_DATA_DIR`: Root of mailboxes, peer inboxes, evidence, locks and traces (default: \<agent dir>/pelegate).
- `PI_CODING_AGENT_DIR`: Agent directory that holds settings.json and the default data root (default: ~/.pi/agent).
- `PELEGATE_CLI_DEBUG`: Set to 1 to print debug logs to stderr.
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

List the other live peer sessions hc knows: id, name, terminal and cwd, and the machine of one that runs elsewhere, which cannot be messaged. Machines that are not connected are named.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate peers --text
```

Exit codes: 0 listed; 2 service failure, for example peers_unavailable outside an hc terminal; 64 usage or configuration error.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate message [--text] [--] <peer> <text...>`

Send \<text> to \<peer>, given by session id or unique name. The words after the peer are joined with single spaces and are never read as options; use `--` before the peer to pass a peer or text that starts with a dash. A peer listed with a machine runs elsewhere and cannot be messaged: the command refuses it and sends nothing. For any other peer, delivery is to its inbox, and it sees the message when it next checks or wakes.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate message reviewer "tests pass, please look at the diff"
```

Exit codes: 0 delivered to the peer's inbox; 2 refused: unknown or ambiguous peer, a peer on another machine, peers disabled, or a service failure; 64 missing peer or text.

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

### Trace commands

#### `pelegate trace status [--text]`

Show whether `trace.enabled` is on in your settings, then what the files hold: their size, the time they cover, the processes, the operations that were lost, and the kept windows. A session reads the setting when it starts, so one that already runs goes on as it began, and a delegated agent does as its owner.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate trace status --text
```

Exit codes: 0 printed; 2 the trace files cannot be listed.

Environment: `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`.

#### `pelegate trace keep [--text]`

Keep the trace files of all processes as they are now, and print the directory that holds them. It takes a little longer than `trace.flushMs`, so that what the processes still have in memory gets in. A kept window stays until `pelegate trace clear`; at most `trace.keptMax` are kept. It holds ids, process ids and times and is not made to be shared: export it for that.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate trace keep --text
```

Exit codes: 0 kept; 2 refused: nothing recorded, too many windows, no hard links, or a file error.

Environment: `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`.

#### `pelegate trace export [--from WINDOW] [--text] <file>`

Write what is recorded now, or a kept window, to \<file> in the Chrome JSON format, which https://ui.perfetto.dev opens. An existing file is refused. The file is made to be shared: it holds no ids, process ids, paths, labels or clock times. It still shows how many agents ran and when they worked, relative to each other.

Options:

- `--from WINDOW`: Export this kept window (its name or directory) instead of the live files.
- `--text`: Human-readable output instead of JSON.

```sh
pelegate trace export slow-launch.json --text
```

Exit codes: 0 written; 2 refused: nothing to export, no such window, the file exists, or a file error; 64 no file, or more than one.

Environment: `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`.

#### `pelegate trace clear [--text]`

Delete the live trace files, every kept window and what a killed `trace keep` left. Exported files stay. A process that still records starts a new file. A `trace keep` that is running fails with a message.

Options:

- `--text`: Human-readable output instead of JSON.

```sh
pelegate trace clear --text
```

Exit codes: 0 nothing is left; 2 something could not be deleted.

Environment: `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`.

### Claude Code integration (experimental)

#### `pelegate mcp` (experimental)

Serve pelegate's tools as an MCP server (newline-delimited JSON-RPC on stdio) for Claude Code. Outside a delegated child it serves the owner tools (delegate_agent and the rest) plus whoami, list_peers and message_peer; inside one (PELEGATE_CHILD set) it serves the child tools. Takes no options.

There is no `--text` mode: stdout is the protocol channel.

```sh
claude mcp add pelegate -- pelegate mcp
```

Exit codes: 0 stdin closed, or SIGTERM or SIGINT; 64 bad configuration.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate status-line` (experimental)

Run by Claude Code's statusLine setting, with its JSON on stdin: print one line with the agents this session started, each with its label, state and age, those that need you first. The states are those pelegate's MCP server in this session last published, which list_agents is made from too. It reads one file, contacts nothing and changes nothing. With no agents, no pelegate in the session or a file it cannot read it prints nothing and exits 0.

There is no `--text` mode: the output is always one line of text.

```sh
pelegate status-line < /dev/null
```

Exit codes: 0 printed, or nothing to show or read; 64 an unknown flag or argument.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `COLUMNS`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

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

### Other commands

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

Run by Claude Code's asyncRewake hook, not by hand: wait for a peer message or an owner notice, then exit 2 with it on stderr so Claude Code wakes. A delivery is led by a fixed notice, immediately before the delivered text, that a delivered message follows and is not an error (Claude Code labels every asyncRewake exit 2 a "Stop hook blocking error"); the envelope follows unchanged. The notice also names a delivery id, by which `hook prompt` confirms that the text entered the conversation; until then the text is kept. Warnings, log lines and alerts reach stderr as they happen, ahead of the notice; only the delivered text waits for the exit code. A failure never exits nonzero except 2, because a hook failure must not disturb the session: it exits 0 with at most one stderr line.

Options:

- `--timeout-ms N`: Wait at most N milliseconds (default 3300000, 55 minutes).

There is no `--text` mode: stderr carries the envelope for Claude Code.

```sh
pelegate hook rewake --timeout-ms 60000
```

Exit codes: 0 timed out, or a failure reported on one stderr line; 2 delivered: the message is on stderr and wakes Claude Code.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate hook prompt` (experimental)

Run by Claude Code's UserPromptSubmit hook, not by hand: record that a turn started and delete the delivered text the prompt holds (in a session that no `hook rewake` served, do nothing). Prints nothing on stdout and always exits 0, with at most one stderr line on failure.

There is no `--text` mode: it prints no result.

```sh
pelegate hook prompt
```

Exit codes: 0 always.

Environment: `PELEGATE_CLI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PELEGATE_CLI_NAME`, `PELEGATE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PELEGATE_CLI_DEBUG`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`.

#### `pelegate hook stop` (experimental)

Run by Claude Code's Stop hook, not by hand: in a delegated child, record the finished turn for the owner; elsewhere, record that the session's turn ended. Always exits 0, with at most one stderr line on failure.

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
- Data root (mailboxes, peer inboxes, evidence, locks, traces): `PELEGATE_DATA_DIR` when set (a leading `~` expands, a relative path resolves against the working directory), else `<agent dir>/pelegate/`, where the agent dir is `PI_CODING_AGENT_DIR`, else `~/.pi/agent`, the same place pi sessions use, so the two see each other. Every process of one agent tree must use the same root: the owner forwards its resolved root to children as `PELEGATE_DATA_DIR`. A host-neutral default is deferred (#61). Settings and definitions are configuration, not state, and do not move with it.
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

## Claude Code as a delegated child

A pi owner can launch a Claude Code session as a delegated child. The child receives the owner's request, steers and replies; its `await_owner` and `notify_owner` reach the owner; and when its turn ends its final answer becomes a `result` record, which the owner delivers as `result:<label>#N`, exactly as for a pi child. The same `ChildRuntime` runs it, over a `ClaudeChildSession` (`packages/pelegate/src/adapters/claude-child-session.ts`) instead of pi's; the composition is `packages/pelegate/src/cli/child-mcp.ts` for the server and `child-main.ts` next to it for the hooks.

Child mode is selected by the `PELEGATE_*` contract in the environment (the same test the pi extension uses: any contract variable present). Outside child mode every command behaves as described elsewhere in this document, and `hook stop` and `hook prompt` are silent no-ops that exit 0.

Launch contract (written by the owner, not by hand). `claude --session-id <uuid> --name <label> --settings <json> --mcp-config <json> --strict-mcp-config --allowedTools mcp__pelegate__*[,granted tools] [--model m] [definition args] --append-system-prompt <preamble>`, where the definition args follow the field table in `docs/usage.md` ("Claude Code definitions"), inside pelegate's clean-environment wrapper, so the session, its hooks and its MCP server carry `PELEGATE_CHILD`, `PELEGATE_MAILBOX`, `PELEGATE_RUN_ID`, `PELEGATE_OWNER_SESSION_ID`, `PELEGATE_SCOPE`, `PELEGATE_LABEL`, `PELEGATE_DEPTH`, `PELEGATE_DEFINITION`, `PELEGATE_ALLOWED_DEFINITIONS`, `PI_CODING_AGENT_DIR` and `HC_TERMINAL_ID`/`HC_TERMINAL_SOCKET`. The one appended system prompt is a short fixed preamble (`CLAUDE_CHILD_PREAMBLE` in `packages/pelegate/src/core/claude-launch.ts`), followed by the definition body when there is one, joined into a single flag (with `systemPromptMode: replace` the body goes in `--system-prompt` instead). It stands in for the role guidance a pi child gets from its tools' prompt guidelines, which MCP cannot carry: it says that `<pelegate from="owner" ...>` texts arriving as hook feedback are the owner's assignment and follow-ups (the "not user approval" line limits approvals, it does not void the assignment), names the owner tools, and says the final answer is delivered as the result. No task prompt is passed on the command line. The settings register `hook rewake` on `SessionStart` (asyncRewake, 3600 s), `hook stop` (synchronous, 30 s) then `hook rewake` (asyncRewake) on `Stop`, and `hook prompt` (30 s) beside `hook rewake` on `UserPromptSubmit`, so a typed prompt arms a wait; the MCP config names one server, `pelegate`, running `pelegate mcp`, marked `alwaysLoad` so that Claude Code does not put its tools behind tool search. A child that gets `delegate_agent` (it has allowed definitions and its tool fields do not take the tool away) also gets `CLAUDE_CHILD_DELEGATION` after the preamble: it can start agents, should end its turn to wait for their reports, and should weigh them as evidence. The `--session-id` uuid must be the one the owner reserved in the bootstrap record (`childSessionId`); a mismatch fails startup with the cause.

The folder-trust requirement. Claude Code shows a trust dialog in a never-trusted working directory, and nothing can pre-answer it without editing the user's Claude Code configuration. Run `claude` once in the child's working directory and accept the dialog before delegating there. The dialog names the repository, not the subfolder or worktree the child was to start in; answering it there covers the child. While it waits for a child to report startup, the owner looks every `launch.startDiagnosticTimeoutMs` for the dialog (hc's status, or the dialog's lines on the screen) and ends such a launch as `launch_failed` without answering it. Start the agent again once you have answered. A prompt it does not recognize ends in `launch.startupTimeoutMs`.

Before any of them reads or changes the mailbox, the MCP server (at opening) and each hook (a waiting `hook rewake` also at every poll) compare `PELEGATE_RUN_ID` with the bootstrap record's run id. A process left from an earlier run of the label takes and writes nothing and says so on stderr: the server does not start, and a hook exits 0 without blocking or waking its session. With a missing or unreadable record the hooks go on as before, and an unreadable one is reported. A label whose earlier launch never started is reset before it is launched again, which removes every `claude-` file and directory of the mailbox: queued and in-flight texts, reports, settled turns and marks.

How the pieces talk. Claude Code starts the MCP server, the hooks and the session as separate processes, so the child runtime (in the `pelegate mcp` process, which lives as long as the session) and the hooks exchange file queues and marker files inside the child's mailbox directory (`packages/pelegate/src/adapters/claude-queue.ts`). The hooks use nothing else: they do not read pelegate's settings or resolve the `hc` endpoint, so neither a broken settings file nor an unusable `hc` environment (an invalid `HC_SESSION`, say) stops a hook from delivering a message or recording a turn. The MCP server does use both: it reports settings problems on stderr, and it exits at start when the `hc` environment is unusable, so a turn recorded then is read once a server starts with a usable one. The queues are: More than one process can write one queue (the MCP server and the hooks of a child, or two owner MCP servers across a restart or with two sessions in one terminal), and a writer takes its sequence number without a lock (#126): it stages the whole entry in a temp file (fsync), reserves the next number (one past the highest in the directory, claimed and in-flight entries and reservations included, and past its own last) by creating `.reserve-<seq>` exclusively, which fails while another writer holds that number, lists the directory again and gives the number up if an entry with that number or a higher one has appeared, and otherwise renames the staged file to its final name and drops the reservation; no file system needs hard links for this. So no two entries present share a number, each writer's entries are read in its write order, and a reader never sees a partly written entry. The number only orders what is present: with two writers, N+1 can appear before N, so a consumer must not keep it as a watermark. A crash while a writer holds a reservation leaves `.reserve-<seq>` and the temp file `.entry.*.tmp` (mode 0600, holding the text); it only skips that number.

- `claude-injections/`: when the runtime injects a request, steer or reply, `ClaudeChildSession.sendUserMessage` writes `{ text, mode, at }` here (mode 0600 in a 0700 directory, names `<seq>-<uuid>.json` read in sequence order), unless an entry for the same record is already queued or in flight. An entry that cannot be read suppresses nothing, so its text may then appear twice. In child mode `hook rewake` watches this queue, not the peer inbox: when entries exist it claims them in order, up to 40,000 characters of text (below) (an atomic rename out of the queue, so the parallel `hook stop` cannot deliver the same entry), marks them _in flight_ under a new delivery id, prints them on stderr joined by a blank line, after a notice line naming the id, and exits 2. It deletes nothing. A failed print puts the entries back. The first request arrives because `SessionStart` arms the hook while the runtime's start injects it. The first wake is held until the MCP server has answered `tools/list` (it writes `claude-tools-listed` in the mailbox, cleared when a server process opens), up to 20 s, plus a 500 ms settle, because a first turn that starts before Claude Code has the tool list has no `notify_owner` to call (`TODO(#73)`). The newest watch takes over (`claude-watch` names it) and an older one exits 0.
- `claude-reports`: a second such directory, the same queue for notices from a child's own agents, written by the MCP server's owner side. The hooks read it after the injections; a notice that does not wake waits for one that does, except while a delivery has left a backlog (next item). A text is _due_ when it wakes or a backlog is left; every injection wakes.
- One delivery, from either hook, joins at most 40,000 characters of text (`DELIVERY_MAX_CHARS`; the notice and JSON around it come on top), because Claude Code (2.1.332) shortens a hook's text over about 50,000 characters when the hook blocks or fails during a turn, and the delivery id in the first line could survive that and confirm a text whose middle never arrived. Entries are taken in order, injections first; the rest stays queued, the result stays held, and the next `hook rewake` or `hook stop` takes it. `claude-backlog` marks that state until both queues are empty, during which a report that does not wake goes out too. A single text over the bound is still delivered alone, not split, so Claude Code can cut it.
- A text printed during a turn enters it only when the running tool call ends (seen live on Claude Code 2.1.x with Haiku): `hook prompt` runs then and deletes the in-flight entry. A long command therefore keeps the text in flight, and it is not queued again while the turn runs.
- Delivery is confirmed, not assumed. `hook prompt` (`UserPromptSubmit`) records that a turn started (`claude-turn-started`) and deletes the in-flight entries whose delivery id the prompt holds. A hook that died holding a claim has its entries put back at once by the next hook or MCP server. A waiting `hook rewake` queues an in-flight entry that no prompt confirmed again once no turn has run for 30 s, so a text can be repeated but is not lost. Only that hook does so: with no watch alive the entry stays in flight, counted as pending, until the next watch starts. A child that 0.5.0 started keeps launch settings without `hook prompt` through an upgrade, and its environment lacks `PELEGATE_CHILD_TURN_HOOKS=1`, which every later launch sets. Without it, `hook rewake` and `hook stop` delete a text once it is printed, as 0.5.0 did, and `hook rewake` does not report a held result. The variable comes from the launch alone, so a plugin or `hook settings` registration that the child loads later, which sets the owner's `PELEGATE_TURN_HOOKS`, changes nothing.
- A waiting `hook rewake`, of a child or an owner, polls every 250 ms but only `stat`s the three directories it reads from (a child's mailbox and two queues; an owner's session records and two queues). It reads them when one changed and for 2 s after that (a file system can keep directory times in steps that coarse), at its deadline, and at least every `mailbox.watchFallbackPollMaxMs` (a child has the owner's value in its environment as `PELEGATE_WATCH_BACKSTOP_MS`, so that every registration it runs uses it). So an overdue text, a dead hook's claim, or a change that shows no new directory time can wait that long. A child whose launch lacks the variable reads at every poll.
- `claude-settled/`: `hook stop` reads the Stop payload and writes `{ finalText: last_assistant_message, sessionId, transcriptPath, stopHookActive, at, requestId }` here (`requestId` is the request the mailbox state names at that moment, open or else last finished) and exits 0 (a failure is one stderr line with cause and action), except that it prints a block decision instead of recording a settle when due texts are queued (see Known limits). It also records the end of the turn (`claude-turn-ended`) and, with each settle, that the child is waiting (`claude-waiting`, cleared once no request is open). The adapter polls this queue (every 250 ms), reports each event to the runtime as a settle, and removes it once what the runtime does with it is on disk: the `result` or late-turn message is written, the failure to write the result is recorded, or nothing is to be written (the result is held, or a question is pending). A run that ended with an interrupt's text still unsent keeps its event until the text is sent, a later run or a new request takes its place, or its own result is durable. Until then no later event is handed over, and a server that dies meanwhile reads the event again after it restarts. A turn whose `requestId` is no longer the open request is reported as a late turn and does not answer the newer one. After a failed result write with attempts left, a restart keeps the request open while such an event is queued. The record takes the UUID in the event's file name as its id, so it is written once (#453). A held result keeps no event: a later turn ends the request, woken by the reports or the text it waits for, which stay on disk. The runtime then writes the `result` record: `completed` with the final text, or `failed` with `empty_result` when the text is empty or the payload had none. A final text over 2 MiB is cut by the hook with a note, so the file stays under the queue's 16 MiB cap.
- `stop_hook_active`. The flag is recorded but does not change the decision: this hook blocks a stop only to deliver queued injections (and records nothing then), so a payload that says Claude is continuing because of a Stop hook means another hook blocked, and this turn really ended. Skipping it would lose the result for good.
- Opening the adapter drops nothing: it puts back what dead hooks had claimed. Settled events are kept: a Stop hook that wrote while Claude Code restarted the MCP server is delivered, and a leftover the runtime does not expect is ignored (no active request). A queue file that does not parse is set aside as `<name>.rejected`; one that only cannot be read is kept and counts as pending. A settle that could not be handled stays queued and is retried every `mailbox.childRetryMs`, up to `mailbox.resultWriteMaxAttempts` times, then is dropped with an error; later ones wait for it. The MCP process closes the runtime once on SIGTERM, SIGINT or a stdout write error (EPIPE, reported with cause and action), then exits 0. They are removed with the mailbox. `PELEGATE_MAILBOX` comes from the environment, so before use it must be a plain directory (not a symlink) directly under `<data root>/mailboxes`; anything else is refused with cause and action.
- Holding, correcting and reporting. The result of a turn is held while an agent of the child is working or has a result the child has not taken, a due text is queued, claimed or in flight, or a later turn has started. An owner interrupt is continued, not answered; a request that does end as `interrupted` is not held, and its result names the agents still working, which keep running. A watch that times out while `claude-waiting` exists wakes the child for one turn that says its result is still held, so that a new wait is armed. A turn that ends with no `Stop` hook (Esc in the terminal) stays recorded as running, so the server records it as ended once `hc` reports the session idle at two scans in a row (every `health.staleScanMs`). A text still pending after `health.blockedAttentionMs` with no turn running is reported to the owner once; a restarted server can report it again.

Child-mode MCP tools. `pelegate mcp` serves `await_owner`, `notify_owner`, `attach_handoff` and `whoami`; the peer tools are hidden. The tools receive the real `ChildRuntime`, so a `notify_owner` writes an `ownerMessage` record and an `await_owner` writes an `ask` record, as in pi. Below `delegation.maxAgentDepth` (the depth in the owner's bootstrap record) the server also runs the owner side of `packages/pelegate/src/cli/owner-main.ts`, without peers or retention. It offers the owner tools (`delegate_agent` and the rest) when the bootstrap's `allowedDefinitions` is not empty or the child already owns agents; with neither, the owner side still runs, so results of existing agents are delivered. The tools refuse to run until startup has verified the process. A `harness: claude` definition lists `agents` as a pi one does (`docs/usage.md`, "Claude Code definitions"). The child's agents load the definitions that a Claude owner can load, bundled and global ones: a child loads no project definitions (`TODO(#77)`). So that a project's restriction is not lost, a name that a file in the project's `.pi/pelegate/agents` (of the directory the agent would work in) defines is refused to a Claude child, for `delegate_agent` and `resume_agent`, and `list_agents` leaves it out and says why. A project file that cannot be read or parsed refuses its name if one unindented `name:` line gives it, and otherwise every name. A definition whose tool fields take `delegate_agent` away gets no definitions to start. If the owner side cannot start, every owner tool is refused with the cause and the action, the owner is told once (again if a restarted server fails the same way), and the result does not wait for the child's agents; a child whose result was already held is woken to finish. Agents it already had are not stopped then, and it cannot stop them itself. Its result is not held for them, so close on result, when it is on, stops them with it, as `stop_agent` on it does, and their results are then not read. If it stays, a later start of the server delivers them. A settings snapshot in the bootstrap that is invalid gives no owner tools, with the cause on stderr.

Known limits:

- Interrupt: Claude Code's `Stop` hook does not run on an interrupt, so `abort()` records the turn as ended and reports it as an aborted settle itself, and the runtime queues the owner's continuation text as it does for pi. If the `Stop` settle of the turn is already queued, as the next event to be handed out, when the interrupt arrives, `abort()` delivers that settle and reports no aborted one, and the text is the next turn (a queued settle of an earlier request does not count: it sends nothing, so the aborted one follows it; behind an earlier event that is queued, being handled or waiting for its retry, the aborted settle is reported, and the queued one, handed out later, does not answer the request). The request stays open and the turn that takes the text answers it. Delivery relies on the `hook rewake` armed when the interrupted turn started still waiting. That recorded end is only assumed, since the key may be late or have no effect: the interrupt marks it (`claude-interrupted`), and until a prompt or a `Stop` hook shows otherwise, no printed text is queued again for being old, so a watch armed while the old command still runs (a compaction arms one) does not repeat the continuation. No `Stop` hook will confirm what that turn's last block held, so the interrupt does: `hook stop` writes `claude-stop-printed` once its print returned, a block recorded there counts as taken in, and any other block entry is queued again. If the turn is interrupted, or the hook is killed, between that write and Claude Code taking the text in, the text is lost. How long that lasts has not been measured; another `Stop` hook that runs slowly may lengthen it. The reverse is also possible: an interrupt handled just before the hook prints, in a turn that goes on, queues the text again, so it arrives twice. If the end of the turn cannot be written, the server still tells the owner about unread text. Where none waits, the text stays queued and the owner is told after `health.blockedAttentionMs` that the agent has not read it; typing any prompt in its terminal lets it continue. Only a text that cannot be queued at all ends the request as `interrupted`, naming the child's agents still working.
- A steer or reply that arrives while a turn runs is normally printed by the `hook rewake` that `UserPromptSubmit` armed, which exits 2 and so reaches Claude during the turn. One that no watch has taken when the turn ends goes out as `hook stop`'s block decision: when due texts are queued at `Stop`, the hook claims them, records the turn as ended, marks them in flight, prints `{"decision":"block","reason":<queued texts>}` on stdout with a synchronous write (a closed pipe fails and the entries are put back), records the turn as going on, and records no settle, so Claude continues with the text and the turn that follows settles the request. Claude Code ignores what a killed hook printed, so the entries are deleted only by the next `hook stop` of the continued turn. Claude Code's hooks reference caps stop continuations: "after stop hooks have continued the turn eight times in a row, Claude Code overrides the next block and ends the turn" (reset when Claude calls a tool). The hook counts blocks in `claude-stop-blocks` in the mailbox (while `stop_hook_active` is true) and after seven records the settle instead, leaving the text queued for the next wake. A text queued after the Stop check is printed by the re-armed `hook rewake`, and the result is held until it has been taken in.
- Since 2.1.333 Claude Code stops waking after 8 quick wakes in a row by one hook. A text printed by a wake it ignores stays in flight, counted as pending, so the result stays held and, with no turn running, the owner is told after `health.blockedAttentionMs`; typing any prompt in the child's terminal arms a watch, which queues it again once no turn has run for 30 s. This follows from the code; no live run has reached that limit.
- If `hook stop` is killed before it records a turn, or cannot write it (a full disk, a mailbox that is not writable), that turn's result is lost: the request stays open until another turn ends, and the server does not tell the owner.
- A text can be repeated after a hook is killed or after Esc.
- Installed plugins are off in a child unless its definition's `plugins` names them. If the hooks of another version of the pelegate plugin run there anyway (named in `plugins`, or forced on by an administrator), its `hook rewake` can still delete a queued text as soon as it prints it.
- After Esc, with `hc` unreachable, a text the turn did not take in is neither queued again nor reported to the owner.
- If Claude Code stops at an owner interrupt and drops the continuation it was printed, a watch armed later by a compaction or `/clear` no longer repeats it. The owner is told that it is unread. It goes out again after a prompt typed in the child's terminal, that turn's `Stop` and 30 s, so an unattended request stays open until then or until the agent is restarted.
- A `claude-turn-ended` file that cannot be read only logs a warning; the owner is not told.
- Esc in a turn that started after the one holding a finished result can keep that result held until the wait for the child's agents times out.
- Two single live checks with Claude Code and Haiku passed. A steer sent during a running foreground command was printed at once by the waiting hook, taken in when the command ended (`UserPromptSubmit` fired then) and delivered once, and the owner got one result. A Claude child started an agent of its own, a message reached it, and stopping the child stopped the whole tree. The size bound, the limit of 8 quick wakes and the project-name refusal have not been run live. A check with stand-in hooks, not pelegate's, saw each of these once with Claude Code 2.1.358: after Esc in a turn that a hook's text started, the waiting hook survives and a later text wakes the session; a text printed just before Esc is not dropped but starts a new turn; `hc` reports the session idle right after Esc.
- After 55 idle minutes the armed `hook rewake` times out and nothing re-arms until the next `Stop` or typed prompt; a child whose result is held is woken for one turn instead.
- No model echo, usage, context usage or session file: the MCP server is not told them, so the owner sees none and the startup model assertion is skipped (`TODO(#74)`). The context-retired marker is not written (`TODO(#75)`).
- The final text is Claude Code's `last_assistant_message` for the last turn only.

## Claude Code as an owner

A Claude Code session can delegate to pi children and to Claude children, and be woken when their results, asks and notices arrive. `pelegate mcp` outside a delegated child (no `PELEGATE_CHILD`) is the owner: it serves the owner tools (`delegate_agent`, `resume_agent`, `steer_agent`, `interrupt_agent`, `reply_agent`, `stop_agent`, `inspect_agent`, `read_agent_transcript`, `read_evidence`, `list_agents`) with `whoami`, `list_peers` and `message_peer`, gated exactly as the pi owner gates them (`enabled` and the schema functions over the settings and the owner scope). Names carry no prefix, so Claude Code shows them as `mcp__pelegate__<tool>`. The composition is `packages/pelegate/src/cli/owner-main.ts`; it builds the same `OwnerSide` (`packages/pelegate/src/runtime/owner-side.ts`, extracted from the pi owner root so neither side imports the other's host) over the same stores: the delegation, messaging (with the owner watcher), inspection, status-tracker, recovery and retention services.

Setup, from a checkout, inside an `hc` terminal:

```sh
claude mcp add pelegate -- node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts mcp
node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts hook settings > /tmp/pelegate-hook.json
claude --settings /tmp/pelegate-hook.json --allowedTools 'mcp__pelegate__*'
```

`hook mcp-config` prints the same server as an `mcpServers` object with the absolute node and `main.ts` paths, for `--mcp-config` or a `.mcp.json`. `hook settings` is the hook half: it registers `hook rewake` on `SessionStart` and `Stop`, `hook prompt` on `UserPromptSubmit` and `hook stop` on `Stop` ("Confirming a delivery", below). Without the hooks the owner tools work but nothing wakes the session; results are then read with `inspect_agent` or `list_agents`.

Identity. The owner's session id and scope id are the Claude session id (`CLAUDE_CODE_SESSION_ID`, or `PELEGATE_CLI_SESSION_ID`), its depth is 0 and its terminal is `HC_TERMINAL_ID`, as for the other commands. Its children inherit that scope through `PELEGATE_SCOPE`. The MCP server process lives as long as the Claude session. It runs recovery once at start, then the status tracker, the owner watcher and retention, and stops them in reverse when stdin closes or on SIGTERM or SIGINT (the order of the pi owner's `session_start` and `session_shutdown`).

What wakes it. An MCP server cannot start a turn, so the owner's `Notifier` is `ClaudeOwnerNotifier` (`packages/pelegate/src/adapters/claude-owner-notifier.ts`): it writes each owner notice's text to a wake queue, `<data root>/owner-wake/<sha256 of the queue key>/`, where the key is the `hc` terminal id plus the `hc` socket path (`terminal:<socket>:<id>`, since terminal ids repeat across cores sharing a data root) when the owner runs inside a terminal and the session id (`session:<id>`) otherwise (`ownerWakeKey`), using the same atomic file queue as a child's injections, and reports delivery to the owner watcher only after the file is durable (so the watcher marks a mailbox record processed only then; a failed write reports failure and the watcher retries). `pelegate hook rewake`, outside child mode, then waits on both the peer inbox and the wake queue. What has content is printed to stderr and the hook exits 2, which wakes an idle session or interrupts a busy one between tool calls. Nothing is deleted or marked processed before the print ("Confirming a delivery", below). Every other outcome exits 0, and the per-session guard keeps one watch per session.

Confirming a delivery (#452). An owner's texts leave as a delegated child's do, through the same code (`cli/child-hook.ts`): claimed, in flight under a delivery id that the notice line names, and printed. A peer message is first taken into a queue of the session, `<data root>/owner-sessions/<sha256 of the session id, shortened>/peer/`, and then treated like a notice. `hook prompt` (`UserPromptSubmit`) deletes the entries whose delivery id the prompt holds; a peer message's processed mark is saved by the watch that sees this, or else by the next one. No sender waits for that mark: `message_peer` returns once the message is in the inbox. A text that no prompt confirmed is queued again by the next watch once it is 30 s old and, counting from the turn end that `hook stop` records, no turn has run for 30 s. So in a session that confirms (below), a text can be repeated, and is not lost to a killed hook. In one that does not, a text is lost if the hook is killed after it wrote the text, once stderr has drained, and deleted its entry, but before its process exited, because Claude Code then discards what it wrote. That is every delivery under old hooks, which give no sign that could end a wait, and under new ones a text queued again, until both turn hooks have run.

One delivery (#480). Claude Code shortens a hook text over about 50,000 characters, so one wake joins at most 40,000 characters of texts, in order; the rest follows on the next arms, whether or not it wakes by itself. A single longer text is cut to its start and gives an evidence id (#487): `hook rewake` stores the whole text in the evidence store, and the owner reads it in pages with `read_evidence`, so no file outside the project has to be read, and the only permission involved is the one the session gives pelegate's tools. The snapshot holds everything the queue held, up to the 16 MiB that bounds a queued text, whatever `evidence.snapshotMaxBytes` is; NUL characters, which evidence cannot hold, are shown as ␀, and the notice says so. The pages are bounded by `evidence.readMaxBytes` and `evidence.readMaxLines`. No mailbox record names the snapshot, so a marker in the wake queue directory (`granted/<evidence id>`) lets the MCP server of that queue, and no other session, read it; Claude sessions that share a terminal share the queue, and so this too. Retention removes the snapshot once it is older than `mailbox.retentionMs`, and `read_evidence` then says so. A later `hook rewake` that cuts the same text reuses the snapshot only while it is younger than half that time, and stores it anew after that, so an id stays readable for at least the other half, counted from when the watch first read the text (a text can then wait up to the watch's timeout before it is printed). These snapshots count toward `evidence.totalMaxBytes`, so very many long texts can push out delivered attachments sooner. A marker outlives its snapshot until a long text is stored more than twice `mailbox.retentionMs` after it (`TODO(#78)`: nothing else prunes markers). A text that cannot be stored (a failed write) is delivered cut all the same, with the cause. The notice also says what to do in a session without the pelegate tools: ask the sender for shorter parts.

Which sessions confirm. A session confirms from its first turn on when its `hook rewake` was registered together with the two turn hooks: the plugin passes `--turn-hooks` to its launcher, and `hook settings` prints `PELEGATE_TURN_HOOKS=1` before the watch. Older registrations have neither, and then a session confirms once both `hook prompt` and `hook stop` have run in it since its own last `SessionStart` (compaction aside); the two marks are in the session's directory. A session that does not confirm has each text deleted as soon as it is written, as before, except that a hook killed before the write now keeps it. Queuing a text again withdraws the printing session's marks and its registration's word, until both marks exist again, so if the hooks fail to confirm, or only one of them was copied by hand, a text is repeated once and not for ever. With `hook prompt` but no `hook stop`, a text that a killed hook lost in the first turn waits for the next `SessionStart`. To get confirmation, update the plugin and start a new session, or print the settings again with `hook settings` and replace the old `hooks`. Claude sessions in one terminal share the wake queue, and the start of one ends the wait for the turns the others had running before it. A nested session therefore takes over a text that its parent has had unconfirmed for 30 s, although the parent's turn still runs, and the parent's next texts are deleted once written until both its turn hooks have run again. Telling a live session from a dead one would need the Claude Code process of each, which a hook cannot name reliably. The session directories and the `session-start-*` files beside them are not removed yet (`TODO(#78)`). `hook prompt` and `hook stop` write nothing in a session that no watch served inside `hc`, stay out of a delegated child (which has its own), print nothing, and always exit 0. After an interrupt no `Stop` runs, so a text in flight waits for the next turn to end. The wake queue is read even when peers are unavailable; the peer problem is then reported only if nothing arrives. Coalescing of bursts stays the service's (`CoalescingNotifier`), so a burst of results is one queue entry and one wake.

Notices with `wake: false` (progress and informational notices) are queued but do not wake the session alone: they are printed together with the next waking notice, in order, and otherwise wait. This follows the pi notifier, where such a notice does not start a turn, and avoids spending a Claude turn on text that needs no answer.

The status line (#79). `pelegate status-line` is a fresh process at every refresh, so it does not read the mailboxes or ask `hc`: that takes more file calls with every agent, which is slow on a network file system, and would derive the states a second time. Instead the MCP server writes what its status tracker, the source of `list_agents`, says about its own children to one file, `<data root>/owner-view/<sha256 of the place>.json` (`packages/pelegate/src/adapters/claude-owner-view.ts`). The place is the host with the `hc` socket and terminal id, or with the session id outside `hc`, so the line survives `/clear`, `/resume` and `/branch` inside `hc`. Outside `hc`, `PELEGATE_CLI_SESSION_ID` wins over the id on stdin, as in the server. The file is written when a child's label, state or start changes, at most once per `ui.statusLineWriteMs`, and removed when no child is listed, when the server closes and, so that no old state stays, when it could not be updated. The calls are asynchronous, one at a time and without `fsync`, so a file system that hangs does not stop the server. While there are children the server also renews the file's modification time every `ui.statusLineRefreshMs`. The command and the next server ignore a file whose writer no longer runs or that missed three renewals, which covers a killed server whose process id was given to another process. The time is the machine's own, not the file server's. Except for a usage error the command exits 0, and it prints nothing when it has nothing to show; `PELEGATE_CLI_DEBUG` says why on stderr. An agent whose lifecycle is `exited` in `list_agents` is `exited` here too while the widget would say `settling` or `lost`; one you stopped, whose result was delivered, is `done` if finished agents are shown. A file of another version of pelegate may not be readable, so after an update the line can be empty until Claude Code, and with it the server, is restarted. Files left by killed servers are not collected (`TODO(#78)`). Seen in a real session with Claude Code 2.1.358: the line appears, ages advance, a waiting child comes first and a finished one leaves. Not seen there, only tested: `exited`, `lost` and the counts of what does not fit.

Definitions and settings. Definitions come from the neutral source: the bundled `packages/pelegate/src/definitions/agents`, `<agent dir>/agents` and `<agent dir>/pelegate/agents`. Project-local definitions (`<cwd>/.pi/pelegate/agents`) and the project's `.pi/settings.json` are loaded only when pi's record trusts the folder: a decision saved with `/trust` in pi, or `defaultProjectTrust: "always"` (the CLI has no trust prompt; `TODO(#77)`; see [Project trust](usage.md#project-trust)). The same answer decides whether a Claude owner's pi children are started with `--approve`, and a Claude child passes it on. A pi owner's own model is passed to a Claude child only when it is a Claude model. A Claude owner has no model to inherit, so a child gets no `--model` unless its definition or a permitted override sets one. Skills a pi definition lists resolve from `<agent dir>/skills` and, in a trusted project, `<cwd>/.pi/skills`, by pi's naming and precedence (`design.md`, section on definitions); a Claude definition cannot list skills.

Children. A pi child is launched as for a pi owner: pi's absolute path from `launch.piCommand`, `--extension` pointing at the pi extension (`@jszaday/pi-pelegate`'s `src/index.ts`) when the CLI can resolve that package next to itself, and omitted otherwise, in which case the child relies on pi's own configuration to load the extension. A Claude child (`harness: claude` in the definition) is launched by the same code path, with the owner's `process.execPath` and `packages/pelegate/src/cli/main.ts` in its hooks and MCP config; pi is not needed for it.

Known limits:

- No panel with a row per agent, owner model or usage in Claude Code (`TODO(#79)`); `pelegate status-line` shows label, state and age, and `list_agents` and `inspect_agent` the rest.
- The status line of a Claude session started inside another one's terminal (from a tool call, or in another pane of a `tmux` in that terminal) shows the outer session's agents while that one has any, because both are found by the terminal. If the outer one has none for a moment, the inner one's take the line until they are gone.
- `read_agent_transcript` and `resume_agent` of a Claude child are unavailable, as for any Claude child (`TODO(#67)`, `TODO(#74)`). The owner has no session file (`whoami` shows none).
- After `/clear` the hook sees a new session id while the MCP server keeps the one it was spawned with. The wake queue is therefore keyed by the terminal both share, so child results still wake the cleared session. Decision: Claude Code's `SessionStart` payload for `source: "clear"` carries the new `session_id` and no previous id, so the hook cannot derive the server's id; a key both sides can compute beats a pointer file (no new state, no stale pointer to reconcile). Outside `hc` there is no terminal, the key falls back to the session id and a `/clear` still strands notices until the server restarts (`/mcp`). Reopen if a payload gains the previous session id, if one terminal ever hosts two live Claude sessions, or if owners outside `hc` need `/clear`. Notices queued by a dead session in the same terminal are delivered to the next one there. Because the old and the new session's hooks can both reach the one queue, only the hook holding a per-queue guard (a process lock `wake:<key>`) reads it; the other still serves its peer inbox. Notices queued before this keying, under the plain session-id directory, are not read after an upgrade (they wait for `TODO(#78)`). Observed live (Claude Code with `--model haiku`, one `/clear`): the old session's armed `hook rewake` survives `/clear` and the new session arms a second one; the survivor holds the wake guard, consumes a queued notice and exits 2, and that wake reaches the post-`/clear` conversation, so nothing is stranded. The peer inbox still follows the session id (`TODO(#65)`).
- One wake carries every queued entry, but a second burst waits for the next arm (after the turn ends, at `Stop`); after 55 idle minutes nothing re-arms until the next `Stop`, as for peers.
- Wake queues of keys that never return (sessions outside `hc`, terminals that are gone) are not collected (`TODO(#78)`); keying by terminal means a `/clear` no longer adds a directory.
- Tool descriptions still say "pi session" (`TODO(#64)`).

## Claude Code integration

Two pieces make a Claude Code session a full peer and owner: the MCP server above (outbound and inspection) and the `asyncRewake` hook below (inbound, for peer messages and, in owner mode, for the owner wake queue). Run Claude Code inside an `hc` terminal.

`pelegate hook settings` prints a settings JSON that registers `pelegate hook rewake` on `SessionStart` and `Stop`, with `asyncRewake: true` and a 3600 s timeout, and `hook prompt` and `hook stop`, with 30 s ("Claude Code as an owner", "Confirming a delivery"). Its command uses the absolute path of the node that ran it and of `main.ts`, because the hook's `PATH` has no `node`. Use it per launch:

```sh
node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts hook settings > /tmp/pelegate-hook.json
claude --settings /tmp/pelegate-hook.json
```

or merge its `hooks` into `~/.claude/settings.json` (or a project's `.claude/settings.json`) to arm every session. Hooks are fixed when a session launches: an already running session needs a restart to get them. Add the MCP server with `claude mcp add pelegate -- node /path/to/pi-pelegate/packages/pelegate/src/cli/main.ts mcp` so the session can also reply.

How it works. `hook rewake` reads the hook's stdin JSON for the session id (falling back to `PELEGATE_CLI_SESSION_ID`, then `CLAUDE_CODE_SESSION_ID`, in the same order as every other command: an explicit override wins), labels the terminal as that peer and waits for one message, like `watch`. On a delivery it prints the envelope on stderr and exits 2, which wakes an idle session or interrupts a busy one between tool calls. The message is marked processed only once its text is out, or confirmed, so a failed write or a killed hook repeats it on a later arm instead of losing it (at-least-once). Every other outcome exits 0: timeout (default 55 minutes, under the hook's 3600 s) and another watch already armed are silent; peers unavailable, a missing or malformed session id, a bad argument, a lock that cannot be verified and any other failure print one line with cause and action on stderr, which Claude Code shows only in debug logs. It never exits 2 without a message, and never exits 64 or 1. A second peer message waits, without any stderr output, for the next arm. `Stop` re-arms after each wake, since a watch ends after one message.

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

A process loads only what its command needs, because every hook is a fresh process and an armed `hook rewake` stays resident (#149). `packages/pelegate/src/cli/main.ts` is the entry and the only file that reads `process.env`. It parses the command, answers help, usage errors, `hook settings` and `hook mcp-config` itself, and imports the rest with literal `import()` calls, which `npm run check` holds to the layer table like static imports and the packed build rewrites to `dist/`. A delegated child's hooks run `child-main.ts` over the file queues; every other command runs `session-main.ts`, which builds the concrete runtime and imports the MCP servers' modules only for `mcp`. A failed `import()` in a hook is one line on stderr, with the action to reinstall, and exit 0, like its other failures. What remains: an owner's `hook rewake` needs the settings and the stores, so it still loads typebox (`TODO(#149)`). Nothing `main.ts` or `child-main.ts` imports statically may reach typebox: `packages/pelegate/test/cli-modules.test.ts` lists the modules each light path loads, so adding one is a deliberate edit there.

`main.ts` (layer `cli-root`) may read `process.env`; `session-main.ts` (layer `cli-session-root`), which constructs the concrete classes, may not. `PELEGATE_CLI_PROJECT_TRUSTED` is no longer honoured; `session-main.ts` warns when it is set. `commands.ts` (the command table: the single source for parsing, help and the generated reference above), `args.ts` (parsing against it), `help.ts` (help text and the generated reference), `config.ts` (agent dir, session id, name), `hook.ts` (hook stdin payload, settings JSON and the exit-code guards), `child-hook.ts` (the delegated child's two hooks over injected queues), `format.ts` (output), `notifier.ts` (the one-message notifier, which prints the message before it counts as delivered), `run.ts` (command orchestration over the `PeerService` port) and `mcp.ts` (the protocol server, generic over the tools it is given) are pure modules in layer `cli`, which may import only `ports/` and `settings/`; `mcp-tools.ts` is its own layer (`cli-mcp-tools`) that may also import `tools/`, `child-tools/` and `presentation/` and typebox; `child-main.ts` (the hooks) and `child-mcp.ts` (the MCP server) are the delegated child's composition (`cli-child-root`: they work from injected dependencies and never read `process.env`), `owner-main.ts` is the Claude owner's (`cli-owner-root`, same rule; it builds `OwnerSide` from `runtime/owner-side.ts`), `owner-hook.ts` is a person's session's `hook prompt` and `hook stop` (`cli-owner-hook-root`: the owner's files and nothing else), `status-line.ts` is the status line command (`cli-status-line-root`: the owner's view file and its text), and `packages/pelegate/src/adapters/claude-queue.ts`, `claude-child-session.ts`, `claude-owner-notifier.ts` and `claude-owner-view.ts` form the `claude-adapters` layer (no pi, store helpers allowed); the rules are in `scripts/layers.config.ts`.
