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

## P2: `gc-evidence-cap`

- Current behavior: total evidence size is unbounded between retention sweeps.
- Trigger: evidence growth is seen in a real store. The fix needs an `evidence` setting and a store method that reports sizes.
- Pointer: the comment block after `describe` in `src/services/recovery.ts`.

## P2: `notice-receipt`

- Current behavior: a notice held for an open pi dialog (up to `dialogDeferMaxMs`) is marked processed before pi has it, and is lost if pi exits meanwhile. A crash inside a coalescing window also loses queued notices.
- Trigger: a lost owner notice is observed. Closing it needs a delivery receipt in the `Notifier` port.
- Pointer: the header comments of `src/adapters/pi-notifier.ts` (held notices, `PiNotifier`) and `src/services/owner-notices.ts` (`CoalescingNotifier`).

## P2: `owner-poison-record`

- Current behavior: the store has no per-record skip or `rejected/` quarantine, so one unreadable record holds back the later records of its mailbox until the file is removed.
- Trigger: an unreadable record blocks an owner's mailbox in practice. The proposed fix is an `onInvalid` option on `list` plus a `quarantine` method on the store.
- Constraint: the fix must quarantine a bad record out of to-owner rather than skip it in place, because retention (`#hasUnprocessedResult` in `src/store/mailbox.ts`) assumes a later record is never marked while an earlier result is undelivered.
- Pointer: the header comment of `src/services/owner-watcher.ts`, and `OwnerWatcher.#drainMailbox`.

## P2: `startup-echo`

- Current behavior: the startup outcome has no model, cwd or session echo fields, so a child that started with the wrong model or directory is not detected by `#startupOutcome`.
- Trigger: a child is seen starting with the wrong model or directory, or `hc` adds echo fields to its startup outcome.
- Pointer: `DelegationService.#startupOutcome` in `src/services/delegation.ts`.

## P2: `child-retirement-guidance`

- Current behavior: only the retirement marker is written. pi still compacts a retired session as usual, and the session reader refuses to resume it.
- Trigger: the `ChildSession` port exposes pi's compaction and message event handlers, which the guidance needs.
- Pointer: `ChildRuntime.#maybeRetire` in `src/services/child-runtime.ts`.

## P2: `status-usage`

- Current behavior: status rows carry only `contextPercent`. Per-child and per-tree token or cost usage is not reported.
- Trigger: a usage field is added to `AgentState`.
- Pointer: the comment block after `describe` in `src/services/status-tracker.ts`.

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
- Pointer: `MailboxStore.remove` in `src/store/mailbox.ts`.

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

## P3: `faults-peer-gc-remove-race`

- Current behavior: peer GC's `#removeDead` checks the inbox mtimes, then `MailboxStore.remove` deletes the whole directory without the sequence lock or a re-check. A message appended in that window is lost although the sender saw a live peer.
- Trigger: the frozen `MailboxStore` port change is approved (for example `remove(mailbox, stillDead?: () => boolean)` run under the sequence lock), or a lost peer message is seen.
- Pointer: `#removeDead` in `src/store/peer-gc.ts`, `MailboxStore.remove` in `src/store/mailbox.ts`, and the todo test in `test/faults/peer-gc-faults.test.ts`.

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

## P3: `child-owner-widget`

- Current behavior: a delegating child shows only the child identity widget, not a row per grandchild. Both widgets share the `pelegate` key. `/pelegate` lists the grandchildren.
- Trigger: a user of a delegating child needs the grandchildren in the widget.
- Pointer: `installChildRoot` in `src/runtime/child-root.ts`, where `createChildStatusWidget` is set up.
