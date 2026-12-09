# TODO

Deferred items only. Priority: P2 important, P3 later.

## P2: ssh and cross-machine peers

- Current behavior: `list_peers` and `message_peer` reach only sessions in the same `hc` core on the same machine; sessions outside `hc` are not listed.
- Trigger: a user needs peers on another host. `hc` already addresses remote terminals (`machine/tN`, `--on`), which is the likely route; confirm its semantics against the installed release first.

## P3: `hc` keep/resume through OSC 7577

- Current behavior: resume goes through the pi session file and `resume_agent`; pelegate does not use `hc` keep/resume.
- Trigger: `hc` documents keep/resume as stable and a user needs a terminal to survive a core restart.

## P3: `hc` parent notes as a transport

- Current behavior: children launch with `no_notify: true`; the file mailbox is the only message path.
- Trigger: `hc` ships structured, durable, acknowledged delivery that survives a core restart and reaches blocked agents without forcing input (the reopen condition in `docs/design.md` section 1).

## P3: auto-start the `hc` core

- Current behavior: if the socket is missing, pelegate fails fast with the hint to run `hc server start`.
- Trigger: users ask for it. It would need one `hc server start` exec, the only concrete reason to shell out.

## P3: `orphan-owner-proof`

- Current behavior: an owner running outside `hc` has no terminal, so its children are treated as orphaned once `orphanTtlMs` passes, even if the owner lives. Parent liveness is the only proof of a living owner.
- Trigger: an owner outside `hc` loses children to orphan reclaim, or a session-activity proof is designed.
- Pointer: `#ownerLives` in `src/services/recovery.ts` (its doc comment).

## P3: `claim-break-port`

- Current behavior: a startup claim held by a dead process is broken by the store's own process check. A claim whose `hc` terminal reports finished while its holder pid lives is not broken.
- Trigger: a startup claim stays stuck after its agent has finished. The fix needs a `MailboxStore` method, which the frozen port does not have.
- Pointer: the comment block after `describe` in `src/services/recovery.ts`.

## P3: `child-handoff-required`

- Current behavior: definitions have no handoff-requirement field, so a completed result is never marked `handoffMissing` and is delivered as is.
- Trigger: agent definitions gain a handoff requirement. The test in `src/services/child-runtime.test.ts` that carries a `todo` option names this tag.
- Pointer: `classifySettle` in `src/services/child-result.ts`.

## P3: `child-cancel-session-switch`

- Current behavior: the `ChildSession` adapter registers no `session_before_switch` or `session_before_fork` handlers, so a user at the child's terminal can switch sessions, and the runtime's session id then no longer matches its state.
- Trigger: the `ChildSession` port exposes session-switch hooks, or a session id mismatch is seen.
- Pointer: the module comment above `CONTEXT_RETIRED_ENTRY` in `src/services/child-runtime.ts`.

## P3: `child-fresh-session-check`

- Current behavior: a reserved session id is checked, but not whether that session already holds conversation, because `ChildSession` cannot list entries.
- Trigger: `ChildSession` gains a way to list session entries.
- Pointer: `ChildRuntime.#start` in `src/services/child-runtime.ts`.

## P3: `child-model-drift-reload`

- Current behavior: the model is asserted only on the first start. A restart accepts whatever model pi selected.
- Trigger: a child is seen running on a different model after a native reload.
- Pointer: `ChildRuntime.#start` in `src/services/child-runtime.ts`.

## P3: `child-lost-settle`

- Current behavior: a settle that fires between `stop()` and the next `start()` (a `/reload`) is lost. The assignment stays active until the next settle or until the owner notices through `hc`.
- Trigger: an assignment is seen stuck after a reload.
- Pointer: `ChildRuntime.#queueSettle` in `src/services/child-runtime.ts`.

## P3: `child-state-after-result`

- Current behavior: if the result append lands but every state write then fails, the state keeps `activeRequestId`, and each retry re-appends the same result record until the attempt budget ends. The failure is only logged.
- Trigger: a duplicate result record is seen after a state-write failure, or the state write gains a repair path.
- Pointer: `ChildRuntime.#flush` in `src/services/child-runtime.ts`.

## P3: `child-notify-cap`

- Current behavior: a child may write any number of owner notices. The owner-side coalescer bounds delivery, but nothing caps the child.
- Trigger: a child is seen flooding its owner's mailbox.
- Pointer: `ChildRuntime.notifyOwner` in `src/services/child-runtime.ts`.

## P3: `child-handoff-persist`

- Current behavior: the handoff selection lives in memory, so a `/reload` between `attach_handoff` and the settle drops it, and the result then has no handoff.
- Trigger: a reload during a handoff is seen, or selections are persisted to state.
- Pointer: `ChildRuntime.attachHandoff` in `src/services/child-runtime.ts`.

## P3: `child-ask-error-in-empty-result`

- Current behavior: an empty result gives only the generic cause. It does not name a rejected `await_owner` attachment.
- Trigger: an empty-result failure is seen after an `await_owner` rejection and the generic cause misleads the user.
- Pointer: `classifySettle` in `src/services/child-result.ts`.

## P3: `mailbox-remove-toctou`

- Current behavior: `assertNotLink` runs before the `state.json` unlink, so a swap to a symlink in between can unlink one file at the link target. Accepted because mailbox directories are private (0700).
- Trigger: mailbox directories can be non-private, for example in a shared location.
- Pointer: `#removeFiles` in `src/store/mailbox.ts`.

## P3: `settle-rollback-race`

- Current behavior: a delegation stop, or a resume rollback that deletes results, may remove the mailbox or request right after the settle check. The state and request are re-read just before the append, but no marker stops the race.
- Trigger: a settle is seen appending to a removed mailbox, or a request is lost after a stop.
- Pointer: `settleDeadAgent` in `src/services/status-exit.ts`.

## P3: `list-issue-scope`

- Current behavior: `list_agents` mailbox warnings include unreadable mailboxes of other owners in the scope, because an unreadable `state.json` cannot be attributed to an owner.
- Trigger: a user sees warnings about another owner's agents in `list_agents`.
- Pointer: the comment block after `describe` in `src/services/inspection.ts`.

## P3: `lock-pid-namespace`

- Current behavior: liveness is `kill(pid, 0)` plus boot id and start ticks. A lock held by a process in another PID namespace (containers sharing a locks directory) looks dead and can be recovered as stale while its holder is alive. Only same-namespace locks work.
- Trigger: containers share a locks directory.
- Pointer: `processExists` in `src/store/lock.ts`.

## P3: `attention-restart-dedupe`

- Current behavior: reminders are kept in memory, so a `/reload` announces an unresolved condition once more.
- Trigger: repeated attention notices after a reload are reported, or a store location for reminders becomes available.
- Pointer: the comment block after `describe` in `src/services/status-tracker.ts`.

## P3: `status-partial-snapshot`

- Current behavior: until the relist lands, an agent missing from a partial `hc` snapshot shows as removed. Nothing destructive follows, because settling waits for the relist.
- Trigger: a running agent is seen shown as removed after a partial snapshot.
- Pointer: `StatusTrackerService.#onItem` in `src/services/status-tracker.ts`.

## P3: `stop-fence-race`

- Current behavior: a stop fences each agent by re-reading its mailbox state and writing it back with `stoppingAt`. A state write by the child between that read and write is lost. The window is one synchronous step, and the next child write restores its fields, but a lost write can also drop the fence, so that agent could start a child mid-stop. The top-down re-walk still reaps that child, bounded by `delegation.stopMaxRounds`.
- Trigger: a lost state write or an agent started under a fenced owner is seen, or the MailboxStore port gains a compare-and-swap or lock.
- Pointer: `TODO(stop-fence-race)` at `fence` in `src/services/shared/reap.ts`.

## P3: `delivery-lock-gc`

- Current behavior: a crashed holder's `delivery-<sha>` lock directory stays when its mailbox is collected before the next claim. Growth is bounded by crashes.
- Trigger: growth of the locks directory is seen, or a locks sweep is added for assignment locks too.
- Pointer: `deliveryLockPath` in `src/runtime/owner-root.ts`.

## P3: `status-progress-file`

- Current behavior: progress is the last `hc` turn or working report, or the last state write. Growth of the session file is not measured.
- Trigger: a stat port is added and progress from session growth is wanted.
- Pointer: the comment block after `describe` in `src/services/status-tracker.ts`.

## P3: `status-load-log-bound`

- Current behavior: a mailbox that stays unreadable logs one warning per store change.
- Trigger: log volume from a persistently unreadable mailbox is seen.
- Pointer: the comment block after `describe` in `src/services/status-tracker.ts`.

## P3: `peer-sender-verify`

- Current behavior: the sender name and session id in a peer record are the sender's own claim; they are not checked against the sender terminal's `pelegate.peer` hc label. The peer inbox is private to this user, so only the same user can write it.
- Trigger: peers ever span users or machines (see the ssh and cross-machine peers entry).
- Pointer: the header comment of `src/services/peers.ts` (delivered text and sender envelope).

## P3: temp-file sweep symlink race

- Current behavior: `sweepStaleTemporaryFiles` in `src/store/fs-atomic.ts` checks once that the directory is not a symlink, then lstat-and-unlinks each temp name by path. A directory on that path swapped to a symlink after the check could make the unlink delete a file outside the store directory. Mailbox directories are private (0700). Callers are `#sweepTemporaryFiles` in `src/store/mailbox.ts` and the sweep in `src/store/evidence.ts`. This is inferred from reading the code; it has not been reproduced.
- Trigger: store directories become writable by other users, for example in a shared location, or a sweep is seen deleting a file outside a store directory.

## P3: `root-logging`

- Current behavior: the default logger has no persistent log. It drops debug, info and warn messages and shows only errors as a pi alert, so warnings are not visible anywhere.
- Trigger: a problem report needs a warning to diagnose it, or a persistent log is wanted.
- Pointer: `alertingLogger` in `src/runtime/owner-root.ts`.

## P3: `session-restart-context`

- Current behavior: a session restarted on the same runtime gets a fresh notifier and a fresh `ChildSession` adapter without pi's context until the next pi event. Alerts raised before then go to the logger.
- Trigger: an alert is lost or misplaced after a session restart on the same runtime.
- Pointer: `NotifierSlot` in `src/runtime/owner-root.ts`.

## P3: `child-retired-delegation-block`

- Current behavior: herdsman blocks `delegate_agent` and `resume_agent` in a child whose context is retired. pelegate does not, so a retired child can still start work.
- Trigger: a retired child is seen delegating.
- Pointer: `ChildRuntime.#onBeforeCompact` in `src/services/child-runtime.ts`.

## P3: `evidence-cap-tombstone`

- Current behavior: `read_evidence` of a snapshot removed by the `evidence.totalMaxBytes` cap gives the generic "No evidence matches ...; it may have been collected or never existed" message, not the cap as the cause.
- Trigger: a user is confused by a trimmed snapshot.
- Pointer: the evidence lookup in `src/services/inspection.ts`.

## P3: `owner-poison-report-crash`

- Current behavior: the quarantine report is best effort. A crash between the move into `rejected/` and the report leaves the record unreported, and the file stays in `rejected/`.
- Trigger: a lost record is found in `rejected/` with no report seen.
- Pointer: `OwnerWatcher.#drainMailbox` in `src/services/owner-watcher.ts`.

## P3: `cli-data-root`

- Current behavior: the CLI keeps its mailboxes, peer inboxes and locks under pi's agent directory (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`), at `<agentDir>/pelegate/`, so it shares them with pi sessions. `resolveAgentDir` duplicates pi's rule because the CLI may not import pi; a test pins the two together.
- Trigger: the runtime is split from the pi extension, or a non-pi host needs a data root that does not depend on pi's directory.
- Pointer: `resolveAgentDir` in `src/cli/config.ts`.

## P3: `cli-peer-service-pi-wording`

- Current behavior: `PeerServiceImpl` errors carry pi-specific actions (for example "run /reload", "start pi inside an hc terminal", "use notify_owner"), which the CLI prints unchanged. The CLI also reads settings from pi's `settings.json` files.
- Trigger: the runtime is split from the pi extension, or a CLI user is confused by a pi-only action.
- Pointer: `#unavailable` in `src/services/peers.ts`.

## P3: `mcp-stateless-revision`

- Current behavior: `pelegate mcp` speaks the initialize-handshake MCP revisions (2024-11-05 through 2025-11-25). A client that only speaks the stateless 2026-07-28 revision (no `initialize`, `server/discover`) gets JSON-RPC -32601.
- Trigger: a target client drops handshake support.
- Pointer: `createMcpServer` in `src/cli/mcp.ts`.

## P3: `mcp-tool-wording`

- Current behavior: the MCP tools reuse the extension's descriptions unchanged, so they speak of "pi sessions" and say replies "arrive automatically as messages". For a Claude Code caller no inbound delivery exists yet, so a reply is only seen by asking the peer to write back and the caller running another tool.
- Trigger: inbound delivery into Claude Code lands, or a caller misreads the wording.
- Pointer: `MCP_TOOL_DEFS` in `src/cli/mcp-tools.ts`.

## P3: `hook-clear-inbox`

- Current behavior: Claude Code's `/clear` starts a new session id, so `hook rewake` arms under the new id and messages sent to the old id stay in its inbox until peer inbox collection removes them. The old id's watch lingers until its timeout.
- Trigger: a user reports messages lost across `/clear`. A fix would drain or forward the old inbox on `SessionStart` with source `clear`, which needs the previous id (not in the hook payload) and a store method to move records.
- Pointer: `TODO(hook-clear-inbox)` in `src/cli/main.ts`.

## P3: `claude-settings-single-source`

- Current behavior: the Claude hook settings JSON is built twice: `claudeSettings` in `src/core/claude-launch.ts` (launch) and `hookSettings` in `src/cli/hook.ts` (the layer rules forbid core importing cli), so the two must be kept in step by hand.
- Trigger: either copy changes, or the layer rules allow a shared pure module.

## P3: `claude-resume`

- Current behavior: `resume_agent` of an agent whose definition has `harness: claude` fails with `launch_failed` ("resuming a Claude Code child is not supported yet"); pi session files are the only resumable kind.
- Trigger: the Claude child runtime can reopen a session (`claude --resume <id>` with the same settings and MCP flags) and the session reader can locate Claude sessions.

## P3: `claude-definition-args`

- Current behavior: a `harness: claude` definition contributes `--model` and its body as inline `--append-system-prompt <body>` (always append, whatever `systemPromptMode` says; `claude --help` lists no `--append-system-prompt-file`, so a long body is visible in `ps` and bounded by the argv limit); its tool policy, context inheritance and thinking level are ignored, and `skills` or `extensions` are rejected.
- Trigger: a Claude definition needs a tool allowlist, `systemPromptMode: replace`, or `claude --help` gains a prompt-file flag (then switch to it to keep the body out of `ps`).

## P3: `neutral-definition-context-files`

- Current behavior: the pi-free definition source (`src/adapters/neutral-definition-source.ts`) loads no AGENTS.md-style context files (the Claude child path ignores them); skills are resolved (`neutral-skills.ts`) without pi's ignore-file filtering or settings skill paths.
- Trigger: a pi child launched by a Claude owner needs partial context inheritance, or a skill hidden by an ignore file is launched.

## P3: `claude-trust-prompt`

- Current behavior: a Claude child in a never-trusted cwd stops at Claude Code's folder-trust dialog; the owner detects it by screen text (`CLAUDE_TRUST_PROMPT_PATTERNS`; confirmed live on Claude Code 2.1.340: the dialog text "Is this a project you created or one you trust?" matched and the launch failed with the screen excerpt and the action) and fails the launch with the action to run `claude` once in that directory.
- Trigger: Claude Code gains a flag or setting to pre-trust a folder; or a later Claude Code release changes the dialog text.

## P3: `claude-child-abort`

- Current behavior: an interrupted Claude Code child settles as `aborted` and the runtime finishes the request as `interrupted` (the owner is told within seconds); the owner's continuation text is not delivered, because no `hook rewake` is armed after an interrupt (Claude Code's `Stop` hook does not run) and typing into the terminal is excluded by FM-10. The child idles at its prompt until a new request or a manual `hc attach`.
- Trigger: users need interrupt-and-continue for Claude children. Re-evaluate then: (1) an FM-10 exception allowing `terminal.send` at one call site, without `force` (needs `test/contract/hc-methods-no-send.test.ts` and docs/prior-art.md FM-10 amended); (3) a post-interrupt hook event that can arm `hook rewake` (for example Notification `idle_prompt`, about 60 s after the turn; unprobed).
- Pointer: `abort` and `sendUserMessage` in `src/adapters/claude-child-session.ts`.

## P3: `claude-queue-claim-orphans`

- Current behavior: `hook rewake` and `hook stop` claim injection entries by renaming them to `<name>.claimed-*`; a hard kill between claim and print leaves the claimed file in `claude-injections/`, and that message is lost (nothing restores or delivers it).
- Trigger: a lost steer or reply is traced to a leftover `.claimed-*` file; then restore stale claims (older than the hook timeout) on the next claim.
- Pointer: `TODO(claude-queue-claim-orphans)` in `src/adapters/claude-queue.ts`.

## P3: `claude-child-tools-settle`

- Current behavior: a child's first `hook rewake` waits (at most 20 s) for the MCP server to answer `tools/list`, then a further fixed 500 ms before waking Claude Code. Samples (Claude Code 2.1.340, six children, haiku): the marker was written 112 ms after the hook started; the wake followed 639 ms and 501 ms after the hook started (marker already present) in the other runs, so the delay is the 500 ms plus up to one 250 ms poll. One child with the settle set to 0 (marker gate kept) called `notify_owner` on its first turn successfully (n=1), so the marker gate alone may suffice, but the original failure (first turn 160 ms after connection, no pelegate tool) was never reproduced, and one success does not bound the race. No Claude Code event reports that its tool list is registered.
- Trigger: n of at least 10 first-turn runs with the settle at 0 and at 500 showing a difference (a run whose first turn lacks the tool counts against 0); or startup latency of Claude children becomes a complaint. Until then the value stays: it costs half a second once per child.
- Pointer: `waitForTools` in `src/cli/child-hook.ts`, `TOOLS_SETTLE_MS` in `src/cli/child-main.ts`.

## P3: `claude-child-session-metadata`

- Current behavior: the MCP server of a Claude Code child is not told the transcript path, usage, context usage or model, so `sessionFile`, `contextUsage` and `model` return undefined. The owner sees no usage and no model echo, and the startup model assertion is skipped.
- Trigger: the owner needs usage or a verified model for Claude children. The Stop payload carries `transcript_path`, from which usage could be read, and the launch argv carries `--model`.
- Pointer: `sessionFile`, `contextUsage` and `model` in `src/adapters/claude-child-session.ts`.

## P3: `claude-child-context-marker`

- Current behavior: `appendEntry` is a no-op for a Claude Code child, so no context-retired marker is written and retirement is not wired (no retirement host is passed to the runtime).
- Trigger: context retirement is wanted for Claude children.
- Pointer: `appendEntry` in `src/adapters/claude-child-session.ts`.

## P3: `claude-child-delegate-onward`

- Current behavior: a Claude Code child gets the child tools and `whoami` only, whatever its depth, so it cannot delegate onward even when the owner's bootstrap depth is below `delegation.maxAgentDepth`.
- Trigger: a Claude child needs to delegate. `OwnerSide` is now pi-free (`src/runtime/owner-side.ts`, built for the Claude owner by `openOwnerMcp` in `src/cli/owner-main.ts`); the child would need its wake queue and the owner tools gated by its allowed definitions.
- Pointer: `openChildMcp` in `src/cli/child-main.ts`.

## P3: `cli-owner-project-trust`

- Current behavior: a Claude Code owner (`pelegate mcp` outside a child) loads project settings and project definitions (`<cwd>/.pi/pelegate/agents`) only when `PELEGATE_CLI_PROJECT_TRUSTED=1` is in its environment; otherwise it uses the bundled and global ones, because the CLI has no trust prompt.
- Trigger: users want project definitions from a Claude owner without the env. Candidate: read pi's trust store.
- Pointer: `projectTrusted` in `src/cli/main.ts` and `openOwnerMcp` in `src/cli/owner-main.ts`.

## P3: `owner-wake-gc`

- Current behavior: `<data root>/owner-wake/<hash of queue key>/` directories (key: hc terminal id, or the session id outside hc) that never come back, with any undelivered entries, are never collected. A `/clear` inside hc no longer adds one.
- Trigger: `owner-wake/` growth is observed, or retention gains a sweep for per-session directories.
- Pointer: `TODO(owner-wake-gc)` in `src/adapters/claude-owner-notifier.ts`.

## P3: `claude-owner-ui-usage`

- Current behavior: a Claude Code owner has no status widget, no owner model or usage, and children inherit no model (they use the definition's or a permitted override). `read_agent_transcript` and `resume_agent` of a Claude child fail as for any Claude child (`claude-resume`, `claude-child-session-metadata`).
- Trigger: users want live status or usage in Claude Code, or a Claude-session reader exists.
- Pointer: `TODO(claude-owner-ui-usage)` in `src/cli/owner-main.ts`.

## P3: Claude plugin bundling

- Current behavior: the Claude Code plugin (`claude-plugin/`) does not bundle pelegate; its launcher finds `src/cli/main.ts` next to the plugin (checkout or npm install), through `PELEGATE_MAIN`, or through a `pelegate` on `PATH`. A marketplace install that copies only the plugin directory fails with a cause and action until one of these is set.
- Trigger: a marketplace release is wanted. The fix is a built single-file bundle, or a plugin `SessionStart` step that installs the package into `${CLAUDE_PLUGIN_DATA}`.
- Pointer: `claude-plugin/scripts/pelegate-run`, `docs/claude-plugin.md`.

## P3: Claude plugin Agent-tool block

- Current behavior: the plugin cannot disable Claude Code's built-in Agent tool; no plugin-level permission or settings key is documented. The user passes `--disallowedTools Agent` or adds `Agent` to `permissions.deny`.
- Trigger: users want it on by default. Candidate: an opt-in `PreToolUse` hook (matcher `Agent`, exit 2 with a pointer to `delegate_agent`) gated by an environment variable; untested live.
- Pointer: `docs/claude-plugin.md`, "Milestone 6".
