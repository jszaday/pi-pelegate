# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Restructure (two packages)

- **Breaking for anything importing from source:** the repository is now an npm workspace of two packages released in lockstep. `pelegate` is the host-neutral runtime, the `pelegate` CLI and the experimental Claude Code integration; it has no pi dependency. `@jszaday/pi-pelegate` is the pi extension and depends on `pelegate` at the exact same version. Import paths change: code under `src/` moved to `packages/pelegate/src` or `packages/pi-pelegate/src`, and `pi-pelegate` imports `pelegate` only through its `exports` map, for example `pelegate/services/launch` (decision and layout: #60, `docs/design.md` section 2.1). Installing `@jszaday/pi-pelegate` from npm or `git:github.com/jszaday/pi-pelegate` works as before (the private root `package.json` carries the `pi` field); a local `pi install <checkout>` needs `npm ci` first.
- `pelegate` is published as its own package with the `pelegate` binary (`npm install --global pelegate`). In the repository its `bin` and `exports` point at TypeScript source, so development and git installs need no build; the packed tarball points at compiled `dist/` (`prepack` rewrites the manifest, `postpack` restores it). The Claude Code integration is labelled experimental in the package docs and in `pelegate --help`, and is importable as `pelegate/experimental/claude`.
- `pelegate` declares `typebox` as a `peerDependency` (`"*"`), not a dependency, because pi supplies and maps `typebox` and a physical copy next to `pelegate` made a second instance under pi. `npm install --global pelegate` still installs it (npm 7+ installs peers). Anything that installs `pelegate` with `--legacy-peer-deps` must provide `typebox` itself.
- The layer table in `scripts/layers.config.ts` covers both packages and enforces the package boundary: nothing in `pelegate` imports `pi-pelegate` or pi. `npm run version:sync -- <version>` sets all versions and the exact `pelegate` pin; `npm run check` fails when they disagree. `npm run pack:smoke` and new CI jobs pack both packages, install the tarballs into an empty directory and run the installed CLI.
- A Claude Code owner launches a pi child with `--extension` only when `@jszaday/pi-pelegate` resolves next to `pelegate`; otherwise the flag is omitted and pi's own configuration must load the extension. `npm test` now names its globs, so helper and fixture files under `test/` are no longer run as tests (the reported test count drops by those files, not by tests).
- The tests that need pi moved to `pi-pelegate`: tool registration through the pi host, and the parity tests against pi's frontmatter parser, settings loader and agent directory.

### Added

- `pelegate freehand` (experimental, #99): an interactive FreeHand session as an owner and a peer. The launcher starts `freehand web` itself, keeps its token in memory and never prints it, asks before trusting the folder, hosts the owner runtime in-process and runs a line-mode terminal client. Results, asks and peer messages are POSTed to the session's message endpoint and marked delivered only after a 2xx (at-least-once); the model calls the owner tools with `pelegate tool`. `--agents-md` writes an optional instructions block into FreeHand's `AGENTS.md`. New settings `launch.freehandOwnerStartTimeoutMs`, `freehandOwnerRequestTimeoutMs`, `freehandOwnerRetryMinMs` and `freehandOwnerRetryMaxMs`. See `docs/cli.md`, "FreeHand as an owner".
- `pelegate tool <name> --json -` (experimental, #98): calls an owner tool from a shell that has no MCP, with the arguments as JSON on stdin and the result on stdout (exit 0, 1 tool error, 2 owner unreachable or caller refused, 64 bad input). It talks to the long-lived owner runtime over a 0600 Unix socket under the data root, authenticated by a per-start token that the owner's launcher puts in its shell (`PELEGATE_TOOL_SOCKET`, `PELEGATE_TOOL_TOKEN`); `pelegate tool` alone lists the served tools. The server is `startToolServer` (`adapters/tool-server.ts`). See `docs/cli.md`, "Owner tools from bash".
- `list_agents` shows each definition's harness (`harness pi`, `harness claude` or `harness freehand (experimental)`), and the `delegate_agent` description says definitions run on pi by default or on Claude Code with `harness: claude`, so a definition that uses a Claude model through pi is no longer mistaken for a Claude Code one (#87).
- Experimental FreeHand children (prototype): a definition with `harness: freehand` runs [Microsoft FreeHand](https://github.com/microsoft/freehand) under a pelegate driver in the child's `hc` terminal, one `freehand -p --json` process per turn. Interrupt is one SIGINT to the spawned process; steers and replies are delivered on the next turn; the driver reports `working`/`idle` to `hc`. New setting `launch.freehandCommand`. FreeHand has one `bash` tool, so a FreeHand child reaches the owner tools through `pelegate child notify|ask|attach` run from its shell (served by the driver over a private file queue in its mailbox; the first prompt names the commands). See `docs/cli.md`, "FreeHand as a delegated child".
- FreeHand children get a best-effort command policy by default (#94): a `pre_bash` hook that `pelegate freehand-policy` runs, installed in the child's isolated `config.json` next to the owner's own hooks. It refuses writes outside the working directory and the temp dir and the obvious network tools, tells the model the cause and action, and adds the refusals to the owner's result text. Definitions opt out with `freehandPolicy: off` or per rule (`freehandPolicy: [allow-network]`, `[allow-writes]`). It is not a sandbox; `docs/cli.md` lists what it catches and what it cannot.
- A FreeHand child's `state.json` carries a new `harness` field (written only for a non-pi harness, so pi and Claude children's state is unchanged). A pelegate build that does not know the field treats that mailbox as corrupt: the experimental FreeHand harness needs this build everywhere that reads its mailbox.
- CLI help from one command table (`src/cli/commands.ts`): `pelegate --help`, `pelegate help <command>`, `-h`/`--help` after any command, `-V`/`--version`, and an unknown option exits 64 with a "did you mean" hint. The command reference in `docs/cli.md` is generated from the table (`npm run docs:cli`) and checked by a test. The Claude Code commands are labelled experimental.
- `PELEGATE_DATA_DIR` overrides the root of pelegate's state (mailboxes, peer inboxes, evidence, locks). Unset, the root stays `<agentDir>/pelegate`, so no existing mailbox moves. The owner forwards its resolved root to every child so both sides agree. Settings and definitions are not moved by it.
- A parent now sees the pi-bg background tasks a child is running (count and first ids) in the status widget and `list_agents`.
- `delegation.stopTasksGraceMs`: stopping or closing a live agent first sends its process SIGTERM, after confirming the pid is that agent's pi, and waits for it to exit, so pi-bg stops its tasks with their TERM grace instead of the terminal kill ending them after about a second. `stop_agent` reports each agent that had background tasks and how it ended.
- `npm run smoke:pi-bg` (opt-in) and a non-required `Smoke (pi-bg)` workflow: a cross-repo smoke test of pelegate with pi-bg on a private herdr-core and a scripted model. Development tooling only.
- Stopping a FreeHand child skips `terminal.interrupt` and the `delegation.stopGraceMs` wait, which could never work for it: a busy child stops in about the driver's shutdown time instead of about 15 s. The launch records `harness` in the agent state for this (#91).

- Experimental FreeHand: a driver killed with SIGKILL (or crashing) no longer leaves its FreeHand run and that run's command alive. A guard process started by the driver ends the recorded process group (SIGINT, SIGTERM, SIGKILL, each after `launch.freehandGuardGraceMs`) after proving the group is the run's, and records what it did in `freehand-guard.log` in the child's mailbox (#92).

### Changed

- **Breaking (tool result):** `list_agents`'s structured result (`details.definitions`) now lists each definition as `{ name, harness }` instead of a bare name. The harness default (`pi`) is now resolved once, where the catalog lists definitions. (#87)
- **Breaking (CLI):** `-h`/`--help` anywhere before a bare `--` now shows help, so `pelegate message bob -h` no longer sends the text "-h" (use `message -- bob -h`). A bad option now reports `Unknown option ... for <command>` instead of `Unknown <command> argument`, and an unknown command no longer prints the whole usage.
- The settings readers take the two settings file paths from the host instead of deriving them from pi's agent directory; the paths are unchanged.
- Deferred work is tracked as labelled GitHub issues instead of `TODO.md`, which is removed. Code sites are tagged `TODO(#<issue>)`, and `npm run check` rejects any other `TODO(...)` form and a leftover `TODO.md`.
- **Breaking:** the bundled agent definitions are reduced to a single neutral `generalist`, a placeholder to disable or replace. It no longer sets `noExtensions`, tools or a prompt with workflow rules, so a child started from it keeps the user's extensions, skills and context files.
- A delegated child whose turn ends while pi-bg background tasks still run is nudged once to wait for, stop or knowingly leave them. If they still run at hand-back, the result is delivered with a warning that lists them instead of reading as final. Without pi-bg nothing changes.

### Removed

- **Breaking:** the bundled `implementer`, `researcher`, `reviewer`, `scout`, `ship` and `validator` definitions. Delegating to one now fails with the unknown-definition error; define it in `<agentDir>/pelegate/agents` or `.pi/pelegate/agents` (see the README, "Agent definitions").

### Fixed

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
