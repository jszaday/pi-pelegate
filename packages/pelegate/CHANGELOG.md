# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- pelegate now warns when another source takes one of its tool names over after startup, for example an extension that loads earlier and registers the name from a command or event handler, or an SDK tool. The check runs at the start of each agent run and warns once per holder, naming the cause and the `tools.namePrefix` setting as the action. An extension that loads after pelegate and registers the same name is shadowed by pelegate's tool; pi 1.10 exposes no signal for that, so it is not detected. (#155)
- `npm run check` fails when a backtick-quoted path in the Markdown does not exist in the tree. (#131)
- `npm run check` fails when the README, the design doc or the Unreleased changelog says pi X.Y.Z is tested but the lockfile pins another version. (#132)

### Changed

- A working child refreshes its last-activity time at most every `health.inactivityMs` divided by the new `health.activityRefreshDivisor` (10, so 60 s by default) instead of on every 2 s pulse, which cut one hour of a working child from 1,800 state writes to 60 and the wake-ups of the owner's watchers with them. The inactivity alert may now fire up to that interval early. Other state changes, the settle and a stop still write at once. (#171)
- The static tool text the model reads on every request is smaller (#103): the tool descriptions, the four `list_agents` guidelines and the file-handoff guidance are shorter, the `files` parameter has one array-level description instead of one per item as well, "do not poll" is stated once in `delegate_agent` and once in the `list_agents` guidance, and the guidance no longer says "for pi to deliver". The instruction-file paragraph of the handoff guidance is kept. No tool or parameter changed.

- Tool results carry less text the model cannot act on (#105): `delegate_agent` and `resume_agent` no longer print the request id, working directory or `hc attach` command, `steer_agent`, `interrupt_agent` and `reply_agent` no longer print record and request ids, `message_peer` no longer prints the session and record ids, and `read_agent_transcript` no longer prints the session file path. They stay in the structured `details`, and the user finds the attach command in `/pelegate`. `list_agents` omits `enabled` and the default `global` origin from definition lines and names disabled definitions on one line. Truncation notices from `inspect_agent` and `read_agent_transcript` say that the user can raise the limit in `/pelegate-settings`.

- The status widget draws a spinner frame without measuring the tree again (#173): `visibleWidth` takes the width of plain text, box-drawing and spinner characters from their length instead of walking graphemes, and the widget lays its rows out once per status snapshot, width, settings and set of elapsed times, then fills in the spinner glyph on each tick. The output is unchanged. With every agent working, widget CPU per hour at 8 and 64 agents falls from about 38 s and 225 s to 3 to 6 s and 13 to 14 s on Node 22, and from about 31 s and 165 s to 1.5 to 3.5 s and 8 to 20 s on Node 24.

### Fixed

- A result or notice sent to an idle owner was marked processed as soon as pi accepted the call, so when pi then failed to start the run (for example a compaction or loadout error before the turn, which pi reports only in its own log) the record was processed without the model ever seeing it. The notice now counts as delivered only at `message_end` of the run it starts; if pi starts no run within the new setting `mailbox.runStartConfirmMs` (default 1 minute) while the session is idle (a busy session is checked again after each wait), the notice is reported failed and sent again, with a warning that names the cause and points to pi's log and `list_agents`. A notice can be sent twice only when pi is about to start the run after the wait ended on an idle session. (#157)
- The status view settles a row at once when the owner saves the processed mark of its result: the owner watcher now tells the status tracker after a durable mark, which re-reads through the existing coalesced path within `ui.statusReloadCoalesceMs`. Before, the row stayed "settling" and its pane open until a file-system notification or the periodic health scan, which on macOS could be the scan. A failed mark save announces nothing, so the row stays unsettled until the retried save is durable. (#141)
- A child's result or notice delivered to an owner that was mid-turn was marked processed as soon as pi queued it, so pressing Escape (which clears pi's queue) lost it for good. Such a notice now counts as delivered only when the running turn takes it (pi's `message_end`); one dropped by an abort is sent again once the run settles. Peer messages now wait for the same receipt, and a later peer message is sent only once the earlier one is in the session, so a resent message never arrives after a later one. A duplicate is possible when a run is aborted without clearing the queue (precedent: pi-herdsman issue 926).
- A pass over an inbox no longer re-reads the processed-ids file once per record: the owner watcher, the peer inbox and the status view take one snapshot of it per pass (`MailboxStore.processedIds`), so the cost no longer grows with the history a mailbox retains. (#147)
- The status tracker logs "could not scan mailboxes" and "owner notice was rejected" once when the failure starts (again if its cause changes) and once when it recovers, instead of at every scan. (#145)
- Finished agents no longer cost work while they sit unchanged: the status view reuses a settled or exited agent's last read until its mailbox changes, and the owner watcher stops watching and draining an exited agent once all its records are delivered and marked; a late record, a processed mark or a resume wakes it again, and nothing undelivered is skipped. A mailbox record that cannot be read is still reported once, also when other mailboxes change meanwhile. (#143)
- Idle sessions no longer wake each other: a state write used to re-set its mailbox directory's mode, which woke every session's mailbox watcher. The mode is now set when the directory is created, or once if it already existed with another mode. Each session watches the mailboxes of its own scope and skips another scope's without opening them, a wake-up that changed nothing calls nobody back and does not redraw the status view, and a mailbox whose state cannot be read is read again only when its file changes. (#142)
- The mailbox poll backs off while nothing changes, up to the new setting `mailbox.watchFallbackPollMaxMs` (default 10 seconds), and returns to `mailbox.watchFallbackPollMs` on a change; its description now says it runs alongside file watching, not only where watching is unavailable. (#142)
- The hourly retention sweep alerts each issue once per session instead of repeating every broken mailbox at every sweep; an issue that clears and then recurs alerts again. (#144)
- `npm run version:sync` copies the root changelog into both packages. (#124)
- Reading evidence whose snapshot was removed by cleanup now says the `evidence.totalMaxBytes` cap (or `mailbox.retentionMs`) removed it and what to do, instead of "it may have been collected or never existed". (#52)
- The catalog neutrality test checks only the generalist definition's content, so a checkout path containing a project name no longer fails it. (#156)
- A process lock whose recorded owner had died, with its PID since reused by another user's process, was reported as "Unable to verify" forever, because `kill(pid, 0)` answers EPERM for such a process. On Linux the recorded boot id and start time now decide whether that process is the owner, so a stale lock is recovered; without that record (other platforms, older claims) the lock stays unverifiable as before.
- A user at a delegated child's terminal could start a new session, resume another or fork, after which the child runtime's session id no longer matched its state. pelegate now cancels `session_before_switch` and `session_before_fork` in a child and shows a notice that names the cause and tells the user to stay in the session or ask the owner to stop the agent. `/tree` navigation is unchanged. (#29)
- Owner attention for one unresolved condition (stale, unacknowledged handoff, overdue interrupt, blocked prompt, spend ceiling) repeated without limit, about 1,400 wake-ups a day at the defaults. The new setting `health.attentionMaxAlerts` (default 5, the first alert included; 0 repeats without limit) bounds it; the last alert says it is the last and that `list_agents` still shows the agent's state. The count lives in memory, so an owner restart or `/reload` starts it again (#41). Narrows #107.
- Signalling a child's pi now reads the process start time before and after the `PELEGATE_RUN_ID` proof and refuses the signal, falling back to `hc kill`, when it changed or cannot be read, so a reused pid is never signalled. (#151)
- A child that restarts after writing its result but before recording the settle in its state now finishes the settle at startup, instead of leaving the request active so a later turn could hand back a second result. (#112)
- A `/reload` right after a child's turn ended no longer loses that turn's result: stopping the child runtime now lets a settle it has already seen finish writing first. (#32)
- A child whose context was retired after context pressure now refuses `delegate_agent` and `resume_agent` with `retired` while its assignment is active, telling the model to hand off instead, as pi-herdsman did. The retirement is also read from the child's session file, so it holds across a `/reload`. (#51)

## [0.3.0] - 2026-12-12

0.3.0 is a compatibility flag day for the shared data root, and its version skips 0.2.0 to release in step with pi-bg 0.3.0. Builds before the tolerant-read change below (0.1.0 is the only released one) reject a mailbox file that carries a field they do not know, such as the optional `backgroundTasks` in a child's `state.json`, so a 0.1.0 session sharing a data root with 0.3.0 can see those records as corrupt. From 0.3.0 on, readers ignore unknown fields, so a field added by a later release no longer repeats this. Upgrade every pelegate and pi-pelegate on a machine together.

### Restructure (two packages)

- **Breaking for anything importing from source:** the repository is now an npm workspace of two packages released in lockstep. `@jszaday/pelegate` is the host-neutral runtime, the `pelegate` CLI and the experimental Claude Code integration; it has no pi dependency. `@jszaday/pi-pelegate` is the pi extension and depends on `@jszaday/pelegate` at the exact same version. Import paths change: code under `src/` moved to `packages/pelegate/src` or `packages/pi-pelegate/src`, and `pi-pelegate` imports `@jszaday/pelegate` only through its `exports` map, for example `@jszaday/pelegate/services/launch` (decision and layout: #60, `docs/design.md` section 2.1). Installing `@jszaday/pi-pelegate` from npm or `git:github.com/jszaday/pi-pelegate` works as before (the private root `package.json` carries the `pi` field); a local `pi install <checkout>` needs `npm ci` first.
- `@jszaday/pelegate` is published as its own package with the `pelegate` binary (`npm install --global @jszaday/pelegate`). In the repository its `bin` and `exports` point at TypeScript source, so development and git installs need no build; the packed tarball points at compiled `dist/` (`prepack` rewrites the manifest, `postpack` restores it). The Claude Code integration is labelled experimental in the package docs and in `pelegate --help`, and is importable as `@jszaday/pelegate/experimental/claude`. The runtime's other subpaths (`exports`) exist for `@jszaday/pi-pelegate`: only it is a supported consumer, and any subpath may change in a release before 1.0.
- `@jszaday/pelegate` declares `typebox` as a `peerDependency` (`"*"`), not a dependency, because pi supplies and maps `typebox` and a physical copy next to `@jszaday/pelegate` made a second instance under pi. `npm install --global @jszaday/pelegate` still installs it (npm 7+ installs peers). Anything that installs `@jszaday/pelegate` with `--legacy-peer-deps` must provide `typebox` itself.
- The layer table in `scripts/layers.config.ts` covers both packages and enforces the package boundary: nothing in `@jszaday/pelegate` imports `pi-pelegate` or pi. `npm run version:sync -- <version>` sets all versions and the exact `@jszaday/pelegate` pin; `npm run check` fails when they disagree. `npm run pack:smoke` and new CI jobs pack both packages, install the tarballs into an empty directory and run the installed CLI.
- A Claude Code owner launches a pi child with `--extension` only when `@jszaday/pi-pelegate` resolves next to `@jszaday/pelegate`; otherwise the flag is omitted and pi's own configuration must load the extension. `npm test` now names its globs, so helper and fixture files under `test/` are no longer run as tests (the reported test count drops by those files, not by tests).
- The tests that need pi moved to `pi-pelegate`: tool registration through the pi host, and the parity tests against pi's frontmatter parser, settings loader and agent directory.

### Added

- Claude Code children (experimental): a definition with frontmatter `harness: claude` launches Claude Code instead of pi (`pi` stays the default). The new setting `launch.claudeCommand` (default `claude`) names the executable. The child runs pelegate's child tools through an MCP server, and the owner reaches it through hooks: requests, steers and replies are injected, the result comes back like a pi child's, and an interrupt settles the turn as `interrupted`. A Claude child cannot yet be resumed or delegate onward (see the open issues, #61 to #81).
- The `pelegate` command-line client and an experimental Claude Code integration, both usable without pi: `pelegate whoami`, `peers`, `message` and `watch` for peer messaging; `pelegate mcp`, an MCP stdio server that gives a Claude Code session the peer tools and, outside a delegated child, the owner tools (`delegate_agent`, `list_agents`, ...); `pelegate hook rewake`, `hook stop`, `hook settings` and `hook mcp-config`, which wake a Claude Code session when a message or result arrives; and a Claude Code plugin (`claude-plugin/` in the `@jszaday/pelegate` package) that registers the MCP server and hooks in one step. A Claude Code owner uses the same mailbox, definitions and settings as a pi owner. See `docs/cli.md` and `docs/claude-plugin.md`.
- `delegation.closeOnResultHoldMs` (default 5 minutes): close on result holds the terminal of a child that handed back with pi-bg tasks still running, until they end or the hold expires, instead of stopping the tasks it left running on purpose. Without pi-bg nothing is held. The "not final" warning says so (#59).
- `list_agents` shows each definition's harness (`harness pi` or `harness claude`), and the `delegate_agent` description says definitions run on pi by default or on Claude Code with `harness: claude`, so a definition that uses a Claude model through pi is no longer mistaken for a Claude Code one (#87).
- CLI help from one command table (`src/cli/commands.ts`): `pelegate --help`, `pelegate help <command>`, `-h`/`--help` after any command, `-V`/`--version`, and an unknown option exits 64 with a "did you mean" hint. The command reference in `docs/cli.md` is generated from the table (`npm run docs:cli`) and checked by a test. The Claude Code commands are labelled experimental. `-h`/`--help` anywhere before a bare `--` shows help, so `pelegate message bob -h` does not send the text "-h" (use `message -- bob -h`); a bad option reports `Unknown option ... for <command>`, and an unknown command no longer prints the whole usage.
- `PELEGATE_DATA_DIR` overrides the root of pelegate's state (mailboxes, peer inboxes, evidence, locks). Unset, the root stays `<agentDir>/pelegate`, so no existing mailbox moves. The owner forwards its resolved root to every child it starts (pi and Claude Code alike) as `PELEGATE_DATA_DIR`, so both sides agree. Settings and definitions are not moved by it.
- A parent now sees the pi-bg background tasks a child is running (count and first ids) in the status widget and `list_agents`.
- `delegation.stopTasksGraceMs`: stopping or closing a live agent first sends its process SIGTERM, after confirming the pid is that agent's pi, and waits for it to exit, so pi-bg stops its tasks with their TERM grace instead of the terminal kill ending them after about a second. `stop_agent` reports each agent that had background tasks and how it ended.
- `npm run smoke:pi-bg` (opt-in) and a non-required `Smoke (pi-bg)` workflow: a cross-repo smoke test of pelegate with pi-bg on a private herdr-core and a scripted model. Development tooling only.

### Changed

- Docs: the mailbox is the only transport between agents; the last hop into a host session may use that host's own input API (never a terminal), under stated conditions (#97). The contract test now also scans the source for `hc` terminal send and keys calls.
- Stored mailbox files (state, bootstrap, startup, processed ids, every record kind, evidence metadata) are now read tolerantly: unknown extra fields are ignored instead of making the file corrupt, while every known field is still validated. This lets differently versioned builds share one data root. Writers stay strict, and `writeState` keeps a newer build's top-level `state.json` fields on rewrite (#101). **Compatibility:** releases before this one still reject unknown fields, so an optional field added by a later release is read only by releases from this one on.
- Stopping a live agent no longer always waits the full `delegation.stopGraceMs` after the interrupt: the wait ends as soon as hc reports the terminal finished or reports idle, polled at `launch.statusPollMs`. A harness that reports no status keeps the full wait, and `stopGraceMs` stays the maximum (#100).
- **Breaking (tool result):** `list_agents`'s structured result (`details.definitions`) now lists each definition as `{ name, harness }` instead of a bare name. The harness default (`pi`) is now resolved once, where the catalog lists definitions. (#87)
- The settings readers take the two settings file paths from the host instead of deriving them from pi's agent directory; the paths are unchanged.
- Deferred work is tracked as labelled GitHub issues instead of `TODO.md`, which is removed. Code sites are tagged `TODO(#<issue>)`, and `npm run check` rejects any other `TODO(...)` form and a leftover `TODO.md`.
- **Breaking:** the bundled agent definitions are reduced to a single neutral `generalist`, a placeholder to disable or replace. It no longer sets `noExtensions`, tools or a prompt with workflow rules, so a child started from it keeps the user's extensions, skills and context files.
- A delegated child whose turn ends while pi-bg background tasks still run is nudged once to wait for, stop or knowingly leave them. If they still run at hand-back, the result is delivered with a warning that lists them instead of reading as final. Without pi-bg nothing changes.

### Removed

- **Breaking:** the bundled `implementer`, `researcher`, `reviewer`, `scout`, `ship` and `validator` definitions. Delegating to one now fails with the unknown-definition error; define it in `<agentDir>/pelegate/agents` or `.pi/pelegate/agents` (see the pi-pelegate README, "Agent definitions").

### Fixed

- A turn a child takes after its result was handed back (for example when pi-bg wakes it because a task it left running ended) is no longer dropped: its outcome reaches the owner as a message on the closed request. (#55)
- When a child's result append lands but its state writes keep failing, retries no longer repeat the result append (it was idempotent but pointless), and an exhausted write budget now reaches the owner as a message naming the cause and the action, not only the log. (#33)
- `pelegate hook rewake` now starts a delivered wake with a line saying a delivered pelegate message follows and is not an error, because Claude Code shows every asyncRewake exit 2 as a "Stop hook blocking error". The sender envelope follows unchanged. The line is worded to fit a child's injected assignment as well as an owner's notice, and `hook rewake` now writes warnings, log lines and alerts to stderr as they happen, for an owner and a child alike (only the delivered text waits for the exit code, so the notice sits immediately before it), so a hook killed during its wait still shows them. (#86)
- An agent missing from a partial hc snapshot now shows as unknown, not removed, until the authoritative relist lands. (#42)
- A mailbox that stays unreadable now logs one warning per cause until it reads fine again, instead of one per store change. (#46)
- A mailbox append no longer fails with "Unable to verify mailbox sequence lock" when the lock holder releases while another sender is contending; this is now treated as contention and retried.

## [0.1.0] - 2026-12-04

First release: a pi extension that ports agent delegation and messaging from pi-herdsman onto herdr-core (`hc`).

### Added

- Delegation tools (`list_agents`, `delegate_agent` and related) that start bounded work in child pi sessions, each in its own `hc` terminal, and deliver their questions and results to the owner as messages.
- Peer tools (`list_peers`, `message_peer`) for top-level sessions.
- Seven bundled agent definitions (generalist, implementer, researcher, reviewer, scout, ship, validator), and support for user-defined definitions.
- A nested footer tree: every descendant of the session is shown under its parent, hidden per parent once that parent has consumed its result.
- Per-agent and per-tree token and cost usage in the footer (`ui.usageDisplay`) and in `list_agents` and `inspect_agent`.
- `whoami`, available to every agent at every depth, reports its own id, label, depth and how others address it; `list_peers` states the caller's own peer id.
- `/pelegate` to list delegated agents and `/pelegate-settings` to show effective settings and their sources.
- A typed, bounded settings schema under the `pelegate` key of pi's `settings.json`, with generated reference docs.
- The `pelegate-guide` skill, which teaches a pi agent to use the tools.

### Notes

- Requires pi 1.8.0, Node.js 22.19 or newer, and herdr-core `hc` 0.1.23 with its server running.
- Experimental and unofficial; derived from pi-herdsman (Apache-2.0).

[0.1.0]: https://github.com/jszaday/pi-pelegate/releases/tag/v0.1.0
