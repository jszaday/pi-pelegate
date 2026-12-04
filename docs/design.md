# pelegate design

pelegate is an extension for the pi coding agent that lets one pi session (the **owner**) delegate work to other pi sessions (**children**) and exchange messages with them. It is derived from pi-herdsman (Apache-2.0, by Jeffrey Boadi), which implements the same ideas on top of the herdr terminal multiplexer. pelegate keeps herdsman's delegation and messaging model and replaces herdr with herdr-core (`hc`, version 0.1.23 at the time of writing), a headless terminal supervisor that exposes a JSON-RPC API over a Unix socket. This document records the goals, the architecture, the `hc` integration, the settings model, the feature map, the test strategy, and the work breakdown. The per-key settings table is not repeated here: it lives in `docs/settings.md`, which is generated from the settings schema.

## 1. Goals and non-goals

Goals:

- Port herdsman's owner-to-child delegation and messaging onto `hc`: the owner tools `delegate_agent`, `resume_agent`, `steer_agent`, `interrupt_agent`, `reply_agent`, `stop_agent`, `inspect_agent`, `read_agent_transcript`, `read_evidence` and `list_agents`; the child tools `await_owner`, `notify_owner` and `attach_handoff`; nested delegation limited by depth; recovery across owner restarts; and local `list_peers` and `message_peer`. The peer tools, kind, service and registry entries are built; only their composition-root wiring remains (section 11). The delegation tool is named `delegate_agent` where herdsman's was `agent`, and herdsman's `load_skill` tool is not ported: skills reach a child through pi's native `--skill` flag.
- Keep one canonical message path, a durable file **mailbox** (a per-child directory of record files, described in section 3). `hc` handles process lifecycle, status, screen reads and interrupt, and nothing else.
- Put every tunable number in one typebox schema, enforced mechanically, so no behavior hides in a literal.
- Isolate layers with narrow seams, so adding a tool or a message kind is a local change.
- Stay Apache-2.0 with provenance kept: copied files carry a header naming pi-herdsman and its copyright holder, and `NOTICE` records the derivation.

Non-goals for the first version: Chief, Manager and Lead roles, projects, workspaces, worktree management and branch integration; ssh or cross-machine peers; pane placement, splits and focus; `hc` parent notes (children launch with `no_notify: true`); `hc` templates and keep/resume through OSC 7577; herdr-app docs and layout. The deferred items are tracked in `TODO.md`.

The mailbox stays the transport until `hc` ships structured, durable, acknowledged message delivery as an RPC that survives a core restart and reaches blocked agents without forcing input. That is the trigger to reopen the choice. Typed notes and `terminal.send` do not meet it.

## 2. Architecture

### 2.1 Layers and the dependency rule

Code is organized in layers under `src/`. An import is legal only if the layer table allows it, and `scripts/check-layers.ts` enforces the table on every import, including `import type`.

| Layer                                                        | Contents                                                                                                                    | May import                                                                                                                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `settings/`                                                  | typebox schema (per-domain fragments in `settings/sections/<domain>.ts`, composed in `schema.ts`), resolution, file sources | typebox, `node:fs`, `node:path`                                                                                                                              |
| `ports/`                                                     | interfaces and types, no runtime code except constant method-name tables                                                    | `import type` from settings                                                                                                                                  |
| `kinds/`                                                     | one contract file per message kind, plus `registry.ts`                                                                      | ports, settings types, typebox                                                                                                                               |
| `backend/`                                                   | `hc` endpoint resolution, JSON-RPC transport, client                                                                        | ports, settings, `node:net`, `node:fs` for endpoint discovery; no typebox, no `process.env`                                                                  |
| `store/`                                                     | mailbox, evidence, locks, session reader                                                                                    | ports, kinds, settings, `node:fs`, `node:path`, `node:crypto`; never pi or `hc`                                                                              |
| `definitions/`                                               | agent definition discovery, overlay and launch plans                                                                        | ports, settings, `node:*`; pi-dependent parts (skills, context files, frontmatter parsing) arrive through the `DefinitionSource` port and an injected parser |
| `core/`                                                      | pure logic: agent state, correlation, delivery, health, depth, message preparation                                          | ports, kinds, settings as a type only; no `node:*` I/O, no pi, no typebox                                                                                    |
| `services/`                                                  | delegation, launch, messaging, inspection, status tracking, recovery, child runtime, peers                                  | core, ports, kinds, settings; never a concrete backend, store or pi; no typebox                                                                              |
| `presentation/`                                              | shared formatting: the service-error formatter, the sender-envelope helper                                                  | ports, settings, kinds, typebox, pi types                                                                                                                    |
| `tools/`, `child-tools/`                                     | tool definitions                                                                                                            | ports (service interfaces via `ToolContext`), settings, kinds, presentation, typebox, pi types; never backend, store or core internals                       |
| `commands/`, `ui/`                                           | slash commands, status widgets                                                                                              | ports, settings, presentation, typebox, pi types; not kinds (they read the `AgentView` port); never backend, store or core internals                         |
| `adapters/`                                                  | pi glue and concrete readers (see 2.4)                                                                                      | pi, ports, settings, kinds, node, and what each adapter wraps                                                                                                |
| `runtime/owner-root.ts`, `runtime/child-root.ts`, `index.ts` | the **composition roots**                                                                                                   | anything                                                                                                                                                     |

A **port** is an interface in `ports/` that a layer depends on instead of a concrete implementation. A **composition root** is a file that constructs the concrete classes and wires them to ports; only the roots (and adapters, for their own wrappers) may do so. Ports live in a types-only layer rather than beside their implementations, because otherwise every import of an interface from `core` or `tools` would cross a forbidden edge and the checker would need fragile type-only exceptions.

Further rules are checked. `process.env` is read only in `adapters/` and the composition roots; everything else, including the endpoint resolver in `backend/`, receives an injected `Env` record and a `SelfIdentity` port. `src/` never imports `test/`. `core/` imports `settings/` as a type only, and `core/`, `services/` and `backend/` use no typebox. `scripts/layers.config.ts` is the single source for the table above, including `presentation/`: shared formatting (the service-error formatter and the sender-envelope helper) that `tools/`, `child-tools/`, `commands/` and `ui/` import so none of them duplicates it. `settings/` never imports pi: its file readers are injected, and the pi adapter supplies only the agent directory and the trust check; pi-dependent parts of `definitions/` sit behind the `DefinitionSource` port, implemented in `adapters/`.

### 2.2 Ports

- `HcBackend`: `hello`, `serverStatus`, `run`, `get`, `list`, `kill`, `rm`, `label`, `read`, `interrupt`, `subscribe(filter, onEvent)`. `ports/` holds the `HcMethodMap` type (method name, the parameters we send, the result fields we read); `backend/` holds the runtime list of method names, `HC_METHODS`, which the client checks against `hello`.
- `MailboxStore`, `EvidenceStore`, `DefinitionCatalog`, `DefinitionSource` (the pi-dependent parts of definition loading, such as skills), `SessionReader` (persisted pi session JSONL).
- `Clock` (now, timers returning handles), `IdGen`, `Logger`/`TraceSink`, `Env`, `SelfIdentity`.
- `Notifier` (delivery into the owner's own pi context; each `OwnerNotice` carries a `wake` flag, and a receipt `deliver(notice, onDelivered?, onFailed?)` fires exactly one callback per notice: `onDelivered` once pi has accepted the message, `onFailed` when pi rejects a message it had accepted, after which the watcher redelivers it) and `ChildSession` (inject a user message, abort, idle check, settled callback, current model, append a session entry).
- Service interfaces: `DelegationService`, `MessagingService`, `InspectionService`, `ChildRuntimeService`, `PeerService`, `StatusTracker`, `Recovery`, and an `AgentView` read model that the status widget consumes.
- `ToolDef`, `CommandDef`, `ToolContext`.

`ports/services.ts` was frozen by the lead before tool and command work began, because those layers are coded against it. Later changes to frozen ports were granted individually: the result record's typed `outcome`, the `wake` flags, the bootstrap's pelegate version, the core id in agent state, and the extra `ChildSession` methods. `DelegationService.stop` (with descendants) belongs to the delegation service, not the status tracker, and service interfaces are built per process with `SelfIdentity`, so their methods take no scope argument.

### 2.3 Message kinds

A **kind** is a type of record that travels through a mailbox. The built kinds are `request`, `steer`, `interrupt`, `reply`, `ask`, `ownerMessage` and `result`; `peerMessage` arrives with the peer tools (section 11). Each kind is one file in `kinds/` holding its typebox schema, its storage strategy (directory, filename pattern, size-limit settings key) and its delivery policy (which side receives it, how it is injected into pi, its acknowledgement rule, and a `wake` flag saying whether an owner notice should start an idle owner's turn). `kinds/registry.ts` lists them. A new kind is one file plus one registry line, and a handler only if the kind needs genuinely new behavior.

Records are written atomically with a filename carrying a monotonic sequence number, so ordering within one mailbox is defined. Delivery is at-least-once: the receiving side keeps a set of processed record ids in its mailbox state and drops duplicates, and marks a record processed only after its injection into pi has resolved. On a busy session or a failed injection the record is retried on the next tick, so delivery never depends on pi's queued custom messages surviving a queue clear. Owner notices coalesce within `delivery.coalesceMs` into one injected message.

Every injected record carries a fixed sender envelope, `<pelegate from="owner|child:<label>|peer:<name>" kind="...">`, and the injected text states that mailbox content is not user approval; tool results that quote a child's screen, transcript or evidence use the same envelope. A `result` record carries a typed outcome (`completed`, `failed`, `interrupted` or `exited`). When `hc` reports a child finished without a result for its active request, the owner writes a synthetic `exited` result so the owner is always told. A result ref `result:<label>#N` names the Nth result record of that agent; `store/result-refs.ts` resolves it, and the evidence store accepts result refs through an optional text source. Context retirement is recorded as a session entry of custom type `pelegate-agent-context-retired` carrying the retired session id.

All durable state lives under one data root, `<agentDir>/pelegate/`, with subdirectories `mailboxes/`, `peers/`, `evidence/` and `locks/`; the composition root passes these paths. A mailbox directory is `mailboxes/sha256(scopeId\0label)[:32]`, where `scopeId` is the root owner's pi session id, passed to descendants through `PELEGATE_SCOPE`. Garbage collection and retention resolve real paths, refuse symlinks, refuse anything outside the data root's real path, and re-check the run id and the label before deleting.

### 2.4 Tool and command registries

```ts
ToolDef = { name; label; description; promptSnippet?; promptGuidelines?;
            parameters: TSchema | ((gate: GateInput) => TSchema);
            enabled?(gate: GateInput): boolean; exposure?; executionMode?;
            execute(params, ctx: ToolContext, signal): Promise<ToolResult> }
GateInput = { settings, scope: {depth, isChild, insideHc} }
ToolContext = { settings, services: {...interfaces}, scope, identity, clock, toolCallId }
```

`ToolDef` also carries optional `exposure` (`model-only` for `await_owner`) and `executionMode` fields, and `parameters` may be a function of the gate input so a schema can depend on settings (for example `delegate_agent` offers `model` and `thinking` only when `delegation.allowAgentModelOverrides` is on, and `cwd` only for a top-level owner when `delegation.allowAgentCwdOverride` is on). Registries are plain arrays in `tools/registry.ts` (`TOOLS`), `child-tools/registry.ts` (`CHILD_TOOLS`) and `commands/registry.ts` (`COMMANDS`); the exported tool and command names are listed in `docs/tools.md`. `adapters/pi-tools.ts` exposes one `registerAll(pi, defs, makeCtx, gateInput)` that returns the registered names and a `refresh()`; the root calls `refresh()` after settings resolve in `session_start`. It evaluates schema functions against the resolved settings and applies visibility gates (`enabled`) with `pi.setActiveTools`, since pi has no way to unregister a tool. The setting `tools.namePrefix` (default empty) is applied to every pelegate tool name, and at `session_start` the adapter compares the resulting names with the tools pi already has: on a collision it alerts with both sources and skips the pelegate tool. Parameter schemas must survive a JSON round trip, so they contain no regular-expression constraints (patterns are checked in `execute`), and a test round-trips every registered schema. The other adapters are `pi-commands.ts`, `pi-notifier.ts`, `pi-child-session.ts`, `node-clock.ts`, the concrete `Env` reader, the settings file readers and the `DefinitionSource`.

### 2.5 Composition roots and lifecycle

`index.ts` selects a root: if the `PELEGATE_*` environment contract is present the process is a child and builds `child-root.ts`; otherwise it builds `owner-root.ts`. The child root wins when both apply (for example when the extension is installed globally and also passed with `--extension`). The factory registers tools and commands only. Watchers, sockets and timers start in the `session_start` handler and stop in an idempotent `session_shutdown` handler. The double-load guard is keyed per runtime instance and released on shutdown, so `/reload` re-registers cleanly. Reload safety: every watcher, timer and subscription callback checks a per-runtime disposed flag and catches its own rejections, and shutdown disposes before a reload rebuilds, so a stale callback from the old runtime cannot act on the new one.

Children belong to the owner session that launched them. After `/new` or `/fork` the new session does not adopt them: they stay listed as orphans (owner gone) and are reclaimed after `delegation.orphanTtlMs`, and `/resume` of the original session reattaches them through recovery.

A child loads the same extension and therefore gets the owner tools too, as long as its depth is below `delegation.maxAgentDepth` (default 4; `delegation.maxScopeAgents` bounds the whole tree); its `parent` terminal for nested children is its own `HC_TERMINAL_ID`. Depth comes from the owner's bootstrap record, never from the child's own environment or settings: a mismatch between `PELEGATE_DEPTH` and the bootstrap is reported and the bootstrap wins. At the depth limit a child runs as a leaf, with the delegation tool stripped from its tools and an empty allowed-definition list.

## 3. Data flow

The flow from owner to child to result:

1. `delegate_agent` calls `DelegationService.delegate`. Core validates depth, capacity and the definition, then allocates a run id and a label. Capacity counts only live, unsettled children: `delegation.maxConcurrentChildren` caps a single owner's, and `delegation.maxScopeAgents` caps live agents across all depths of one scope (counted from the `pelegate.scope` labels). A settled child that is still running does not hold a slot. `resume_agent` runs the same depth and capacity checks, and refuses when a live terminal already runs the same session file (a single-writer guard checked by label and by the session's activation lock). The model gate lives in the definition catalog's launch plan: the service passes a model only for a user- or model-requested override, and an inherited owner model is added by launch itself as `--model`.
2. The store claims the mailbox and writes the **bootstrap** (the owner's resolved settings snapshot, the definition, identity) and the `request` record with its correlation id.
3. `services/launch.ts` builds `terminal.run` (section 4.3). The `pelegate.*` labels are set by that call itself, so a crash between launch and bookkeeping leaves a terminal that recovery can still find. The owner records the returned terminal id in agent state.
4. In the child, `index.ts` sees the `PELEGATE_*` env and builds the child root. The child verifies its identity: the labels of terminal `HC_TERMINAL_ID` must carry `pelegate.run` equal to `PELEGATE_RUN_ID`. The bootstrap carries pelegate's version and the record protocol version, and a child refuses a mismatched bootstrap with a startup failure that names the cause and the action. It claims the assignment lock, reads the request, injects it with `ChildSession.sendUserMessage`, and writes a startup outcome. A child also asserts that its model matches the one the owner expected. The ready outcome also carries an optional `echo` (`model`, `cwd`, `sessionId`); the owner compares the cwd by real path, and the model that the full launch argv fixes with `--model` (an inherited owner model, the definition's, or `launch.extraArgs`, the last one winning as in the child), and a mismatch fails startup as `launch_failed` naming expected and actual. A missing echo field is not verified. The owner waits for that outcome within `launch.startupTimeoutMs`, racing it against `hc`'s `finished` and `removed` events: a child that dies at startup fails fast as `launch_failed` with a screen excerpt instead of waiting out the timeout. If the tool's abort signal fires or the wait times out, the owner rolls back (`kill`, `rm`, release the claim).
5. Steer, reply and interrupt: the owner writes a record; the child's watcher injects it. `interrupt_agent` also calls `terminal.interrupt` directly (section 4.5).
6. Ask and notify: the child writes `ask` or `ownerMessage` records; the owner's watcher (owned by the messaging service) delivers them through `Notifier` into the owner's context. `Notifier` uses `pi.sendMessage` with `triggerTurn: true` so an idle owner wakes up; injection into a streaming session always sets `deliverAs`.
7. On `agent_settled` the child writes a `result` record, with handoff attachments stored in the evidence store. The owner's watcher correlates it to the request id and delivers `result:<label>#N`.

Spend and attention limits sit on top of this flow. `delegation.maxTurnsPerAssignment` and `delegation.maxAssignmentWallClockMs` (0 disables each) cap one assignment; on exceeding either, the owner sends `terminal.interrupt` and raises an attention notice, and never kills automatically. When `hc` reports a child blocked for longer than `health.blockedAttentionMs`, the owner is notified with a bounded screen excerpt (limits in the `inspect.*` settings). `delegation.contextRetirement` governs whether a settled session may be resumed.

**Status sources.** pi emits OSC 7501 (a terminal escape sequence reporting `idle`, `working`, `done`, `blocked` or `error`, plus a kind); `hc` stores it and publishes `status` and `turn` events. `core/agent-state.ts` merges that into the mailbox lifecycle (accepted, running, awaiting-owner, settled, exited). The mailbox is authoritative for the assignment. `hc` is authoritative for process liveness and for attention states such as blocked on permission, question or auth. The design does not depend on OSC 7501 arriving promptly: the mailbox lifecycle is primary. Health attention (inactivity, handoff overdue, interrupt or handoff episodes) is a pure calculator in `core/health.ts` driven by `Clock`; the services schedule the blocked, ask, lost and result-error episodes with the generic attention-schedule helpers. The child writes its model, thinking level and context percentage into its agent state on each settle and at `ui.presentationMinIntervalMs` while working, and the status tracker reads them into the `AgentView` rows.

## 4. The `hc` integration

### 4.1 Endpoint resolution

`backend/hc-endpoint.ts` mirrors `hc`'s own resolution, in this order: the setting `hc.socketPath` if non-empty; `HC_TERMINAL_SOCKET` when running inside an `hc` terminal; `HC_SOCKET`; the `socket` key in `$XDG_CONFIG_HOME/herdr-core/config.toml`; otherwise `<run>/<HC_SESSION or "default">.sock`, where `<run>` is `$XDG_RUNTIME_DIR/herdr-core`, else `/run/user/<uid>/herdr-core` if it exists, else the state directory. `HC_TERMINAL_ID` is trusted as the caller's identity only when the socket of `HC_TERMINAL_SOCKET` equals the resolved socket. The resolver validates that the path, and its `.holder.<8hex>.sock` sibling, fit in 108 bytes and reports the length problem by name.

There is no auto-start. If the socket is missing, the error says to run `hc server start` (auto-start is deferred in `TODO.md`). On `hello` the client asserts protocol generation 1 and that every method in `HC_METHODS` appears in the reply's method list, failing with the missing method's name; optional features are detected from the same list.

### 4.2 Two connections

A connection that has subscribed to events serves no further requests, so the client holds two: a request connection and an event connection. Notifications arrive as `{method:"event", params:{type, terminal, seq, data}}`. The event connection must be drained continuously, because `hc` drops a subscriber that is silent for 30 seconds. `missed` and `heartbeat` are notification methods, not event types: `missed` triggers a fresh `terminal.list` snapshot, and `heartbeat` (every 15 seconds) feeds a watchdog that reconnects with capped backoff when it lapses (`hc.heartbeatGraceMs`). The client also handles `removed`, `restarted` and `labels` events and honors `read.complete = false` in screen reads. Request errors are mapped from the `data.kind` field.

### 4.3 Launch contract

An `hc` child inherits the core's environment and working directory, not the caller's. Launch therefore always passes everything explicitly:

- `argv`: `[launch.piCommand, --extension <absolute src/index.ts>, --session-id <id> (fresh) or --session <file> (resume), --approve when launch.approveProject, ...definition args, ...launch.extraArgs]`.
- `cwd`: always set. Resume uses the session file path with the original cwd, because `--session-id` is per-cwd and cannot be combined with `--session`.
- `env`: with `launch.cleanEnv` (default true, never project-overridable) the program is wrapped as `env -S '-i NAME=${NAME} ...' <absolute pi path> ...`, because `hc` merges the core's own environment into every child. The assignments name variables only, so values travel in `terminal.run`'s `env` parameter and never appear in argv, which `terminal.list` and `ps` would show. The wrapper also drops what `hc` itself puts in a terminal, which the child needs to prove its identity, so `launch.keepTerminalEnv` lists the names to keep. The pi path is resolved to an absolute path on the owner side. The variables are the `PELEGATE_*` contract (`PELEGATE_MAILBOX`, `_RUN_ID`, `_OWNER_SESSION_ID`, `_SCOPE`, `_LABEL`, `_DEPTH`, `_DEFINITION`, `_ALLOWED_DEFINITIONS`, `_CHILD=1`) and `PI_SUBAGENT_CHILD=1`; `PI_CODING_AGENT_DIR`; `PI_PROGRAM_STATUS=1` so pi reports OSC 7501; and the owner's variables selected by the `launch.envPassthrough` allowlist (names or globs). The `env -S` wrapper does not affect `hc` status reporting: `hc` detects no agent from argv, and status and turns come from the OSC 7501 reports pi prints itself, which pass through because `env` execs pi. The `agent` field of `terminal.list` reads `env` only until pi's first report, then `pi`; pelegate does not read that field.
- `labels`: `pelegate.run`, `pelegate.owner`, `pelegate.scope`, `pelegate.label`. No terminal `name` is set, so name collisions cannot occur.
- `parent` and `caller`: the owner's `HC_TERMINAL_ID` when present; `outlive_parent = delegation.childrenOutliveOwner`; `no_notify: true`. An owner outside `hc` launches without a parent and cannot use peers (the result says why).

### 4.4 Settings snapshot

See section 5. The bootstrap record carries the owner's resolved settings; the child uses that snapshot and ignores its own local overlay except for `ui.*`. The child validates the snapshot with the same schema (`settingsFromSnapshot`), accepting every key regardless of the project-overridable flag, since the owner already enforced it. This keeps both sides consistent on tunables such as `mailbox.protocolLimitBytes`. The bootstrap also records pelegate's version and the record protocol version (section 3, step 4).

### 4.5 Stop and interrupt

`interrupt_agent` sends `terminal.interrupt`: for a status-reporting pi it presses Esc and reports `stopped`, for a plain process it sends Ctrl-C and reports `exited`. This is the primary mechanism, so there is no fallback to another stop method. The mailbox `interrupt` record is still written, for the child's own bookkeeping. If the child does not return to idle, or does not acknowledge the mailbox record, within `delegation.interruptRecoveryGraceMs`, the owner raises an attention notice; it never escalates to kill on its own.

Stopping a subtree is one routine (`services/shared/reap.ts`) shared by `stop_agent`, close on result and the orphan sweep: fence, then reap top-down to a fixpoint. First every member of the subtree known from mailbox states and `pelegate.owner` labels (never `parent`) gets `stoppingAt` in its mailbox state; a fenced agent refuses `delegate_agent` and `resume_agent` with `owner_stopping`, and its owner watcher and status tracker hold notices about its children, so the stop cannot wake it into respawning them. Then the target is reaped, then its children, level by level: `terminal.interrupt`, wait `delegation.stopGraceMs`, `terminal.kill` (SIGHUP; produces a `finished` event with reason `killed`; a no-op on an already finished terminal), then `terminal.rm` only after `finished` is seen (`rm` on a live terminal fails with kind `live`). After each level the terminal list and mailbox states are read again, and any descendant of what was reaped that is not yet reaped joins the next level, so an agent started after the first walk is reaped too. The loop ends when nothing new is found or after `delegation.stopMaxRounds` levels, when what is still pending is reported. A kill whose exit cannot be confirmed is the only warning; it is not marked exited. An abort or error cancels the stop: the fence is lifted from every member not yet reaped, so no live agent stays fenced. A crash or `/reload` mid-stop can still leave fenced agents running; at owner start, recovery finishes that stop for each live agent the session owns that carries the fence, and tells the user once. The pi session file is kept so `resume_agent` can continue it.

Close on result treats delegation as structured concurrency: a child's terminal lives as long as its assignment. A child cannot settle while one of its own children has an active request (the deferred settle), so the tree collapses bottom-up as results bubble up. Once the owner's watcher has marked a child's result processed, the status tracker closes that child after `delegation.closeOnResultDelayMs` (default 0) through the same routine, which also reaps any descendant still live. The close re-checks that the run is unchanged and still finished. A `resume_agent` inside the delay does not wait for it: since a session runs in one terminal only, the resume closes the settled run's terminal (and any descendant still live) itself, then launches the new run, and the pending close finds a different run and does nothing. A settled state stays settled (only agents cut short are marked exited), and the row reads `done`; an agent marked exited reads `done` only when a stop marked it (it carries the fence), so a crashed agent reads `lost`. Finished agents (settled or exited, result consumed) are hidden from the widget and `list_agents` after `ui.finishedRowLingerMs` unless `ui.showFinishedAgents` is on; records are kept until retention. A follow-up goes through `resume_agent`, which starts a fresh terminal from the session file.

### 4.6 Recovery by label

Each agent's state records `hc`'s core id (from `hello`) at launch. On reconnect or recovery, a different core id means the terminals belong to another core: the agents are marked liveness-unknown and the owner is alerted with cause and action; pelegate never kills or removes by terminal id across cores. On owner start, recovery lists the owner's agent states from the store and calls `terminal.list {all: true}` filtered by `pelegate.*` labels, then reattaches watchers to live terminals and marks the rest exited. It never relies on `parent` or `children_of`: a child launched with `outlive_parent` keeps a stale pointer to a dead parent. `all: true` is used for recovery and stop verification because `terminal.list` omits finished terminals by default; `terminal.get` returning `not_found` maps to exited or removed. Because the labels are written at launch, recovery works even if the owner crashed before recording a terminal id. A single label match on a live terminal is the identity proof; herdsman's workspace lifecycle lock and repeated identity observations are dropped.

At owner start and on every retention round an orphan sweep also runs: a live terminal of this scope whose owner session is exited or being stopped, or has no mailbox state and no live parent terminal, is fenced and its subtree reaped, and the user is told once which agents were closed. Terminals owned by the scope's root session are never swept, since they outlive the root for crash and `/reload` recovery, and nothing outside the scope's label is touched.

Retention keeps the store bounded: settled mailboxes and evidence are garbage-collected after `mailbox.retentionMs`, and total evidence is capped by `evidence.totalMaxBytes` (retention trims only delivered evidence of settled or exited mailboxes, oldest-settled first, and never an unreferenced snapshot younger than `mailbox.retentionMs`, evidence named by an unprocessed record, or evidence of a live mailbox), and children whose owner is gone are reclaimed after `delegation.orphanTtlMs`. Collection follows the safety rules of section 2.3 (real paths, no symlinks, nothing outside the data root, label and run id re-checked). Peer inboxes are not collected by the mailbox sweep; the peer service will own that.

## 5. Settings model

Settings come from three sources, lowest precedence first: schema defaults; the global `pelegate` key in `<agentDir>/settings.json`; and the `pelegate` key in `<cwd>/.pi/settings.json`, read only when pi reports the project as trusted (`ctx.isProjectTrusted()`) and only for fields marked **project-overridable** in the schema. pi's `getSettings()` returns an already-merged view, which would make provenance and the project-overridable rule unenforceable, so `settings/sources.ts` reads the two files itself: `fileReaders({agentDir, projectDir, isProjectTrusted})` reads `<agentDir>/settings.json` and `<projectDir>/.pi/settings.json` and takes the `pelegate` key from each (there is no separate fallback config file). The pi adapter supplies only `agentDir` (pi's `getAgentDir`) and `ctx.isProjectTrusted`; `settings/` itself never imports pi. Resolution applies defaults, validates each value against its key's bounds, and checks cross-field rules. An invalid value falls back to the lower layer's value for that key and is reported as an issue naming the key, the bound and the file, and an unreadable or unparseable file becomes an issue too, so one typo never disables delegation and nothing is silent. The owner's callers surface the issues.

Project overrides are limited to low-risk keys. Never project-overridable: `launch.piCommand`, `launch.envPassthrough`, `launch.extraArgs`, `launch.approveProject`, the cwd and model override gates, `delegation.allowedAgentModels`, and `hc.socketPath`, since each lets a repository change what runs or where.

Cross-field rules include payload limits not exceeding protocol limits, repeat intervals ordered, the startup timeout exceeding the start-diagnostic timeout, reconnect delay not exceeding its cap, and `delegation.stopGraceMs` not exceeding `delegation.interruptRecoveryGraceMs`; the authoritative list is in `settings/resolve.ts`. The owner serializes its resolved settings into each child's bootstrap (section 4.4). `/pelegate-settings` prints each key's value and source; its formatter is a pure function.

The key table, defaults, bounds and project-overridable flags are in `docs/settings.md`, generated from the schema; edit the schema, not that file. `src/settings/**` is exempt from the literal check, and every task that copies herdsman code must lift any function-local numeric literal it finds into a schema fragment.

## 6. Feature map

Kept, with the `hc` operations used:

| Tool                                                    | `hc` ops                                     | Notes                                                                                                                             |
| ------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `delegate_agent`                                        | run, get, subscribe; kill and rm on rollback | Placement, readiness probe and herdr session identity are dropped, replaced by labels, `HC_TERMINAL_ID` and a session id we pass. |
| `resume_agent`                                          | run                                          | Same launch builder; copies herdsman's context-retirement check.                                                                  |
| `steer_agent`, `reply_agent`                            | get (liveness) / none                        | Mailbox only.                                                                                                                     |
| `interrupt_agent`                                       | interrupt                                    | Section 4.5.                                                                                                                      |
| `stop_agent`                                            | interrupt, kill, rm, list                    | Replaces herdsman's Ctrl-C/Ctrl-D sequence.                                                                                       |
| `inspect_agent`                                         | read, get                                    | `terminal.read {lines}` and the single foreground process; multi-process enumeration is dropped.                                  |
| `read_agent_transcript`, `read_evidence`                | none                                         | Read the pi session file and the evidence store.                                                                                  |
| `list_agents`                                           | list                                         | Mailbox states joined with `list` by owner label.                                                                                 |
| `await_owner`, `notify_owner`, `attach_handoff` (child) | get                                          | Child side; parameter schemas and guidance text copied.                                                                           |
| `list_peers`, `message_peer`                            | label, list                                  | Local peers only (below).                                                                                                         |

Nested delegation and recovery are kept (sections 2.5 and 4.6).

Peers (built except root wiring; section 11), top-level sessions only (a child gets `peers_unavailable` and the roots hide the tools there): a top-level session running inside `hc` labels its own terminal `pelegate.peer=<sessionId>`, `pelegate.peer.name` and `pelegate.peer.cwd`, and removes them on shutdown. `list_peers` is a label-filtered `list` of live terminals. `message_peer` writes a `peerMessage` record to `<dataRoot>/peers/<sessionId>/inbox`, which the recipient's watcher delivers through `Notifier`. Outside `hc` the session is not listed. No supervision, presence leases or transport carry over.

Dropped: herdsman's `load_skill` tool (skills go to a child through pi's `--skill <path>`), the Chief, Manager, Lead and staff tools, message_manager and message_chief, projects, workspaces and worktree tools, the `/herdsman` menu and placement command, the herdr presentation module as a whole (only the render and format code that the two status widgets use is kept, below), the supervisor staff widget, and the herdr-only constants for pane ratios and foreground-process enumeration.

Deferred: ssh peer transport, `hc` keep/resume, `hc` parent notes as a transport, and auto-starting the core (all in `TODO.md`).

Status widgets: the footer look of pi-herdsman is kept. The owner-side agent widget and the child-side widget are ported faithfully, renamed from `pi-herdsman` to `pelegate`, together with the render and format helpers they use from herdsman's presentation module (copied with provenance headers). The supervisor `pi-herdsman-staff` widget is excluded. The widgets read the `AgentView` port and show at most `ui.statusWidgetMaxRows` rows. The status tracker applies hc events at once and re-reads mailboxes after `ui.statusReloadCoalesceMs`, so a burst of writes costs one read. The widget redraws at once after a quiet `ui.redrawCoalesceMs` window and draws later changes in that window together at its end; a separate `ui.spinnerFrameMs` tick, running only while a row is working or starting, redraws the spinner and elapsed times from cached data.

What replaces herdr-only features: pane focus and splits are gone, and users run `hc attach <terminal>` (`/pelegate` prints the command); agent detection is unnecessary because pi reports OSC 7501; identity proofs are labels plus `HC_TERMINAL_ID`; the herdr workspace id becomes `scopeId`.

## 7. Test strategy

Unit tests sit next to their sources and exercise services through ports with a fake `hc`, a fake `Clock` and `IdGen` (no real sleeps), and a real store on a temporary directory. The fake `hc` is `test/support/fake-hc.ts`: a scripted state machine with a call log and event injection. It lives under `test/` so `src/` can never depend on it.

Contract drift is caught by a vendored OpenRPC fixture, `test/fixtures/hc.openrpc.json`, captured from the installed `hc` binary's `hc schema` and refreshed only by `scripts/refresh-hc-schema.ts`. Every request the real client builds and every result the fake returns is validated with ajv against it, and a test asserts that each result field the code reads exists in the schema. Negative controls prove the checks can fail: a malformed request and a malformed result must be rejected, and the fake rejects methods absent from the fixture. An opt-in test diffs live `hc schema` against the fixture.

Mechanical checks (`npm run check`): `check-literals.ts` walks `src/**` with oxc-parser and fails on numeric literals other than 0, 1 and -1 (outside `settings/` and tests; a line may carry `// pelegate-protocol: <reason>` for wire constants such as the protocol generation), on literal timer delays, and on `Number()` of string literals. `check-layers.ts` enforces section 2.1. Each has fixtures that must fail (`core` importing `backend`, `tools` importing `store`, `core` importing `node:fs`, a bad literal) and fixtures that must pass. A documentation parity test, `test/docs-parity.test.ts`, imports the three registries and asserts that the entry names in `docs/tools.md` equal the registry names in each group, and that the tool list in `skills/pelegate-guide/SKILL.md` equals the owner and child tool names, in both directions. The composition-root tests assert that registered names equal registry names, that names are unique, and that every kind has its contract. A tool registered with `tools.namePrefix` set is covered by the adapter tests, not the docs test: the docs name tools without the prefix.

Isolation guarantees, learned from an incident where an inherited `HC_TERMINAL_SOCKET` pointed a test at the real core: `scripts/test-env.mjs` deletes `HC_TERMINAL_SOCKET`, `HC_TERMINAL_ID`, `HC_SCOPE` and `HC_SESSION`, sets `HC_SOCKET` to a nonexistent temporary path, points `XDG_RUNTIME_DIR` and `PI_CODING_AGENT_DIR` at temporary directories, and sets `PELEGATE_TEST=1`. With that flag set, `backend/hc-rpc.ts` refuses any socket outside `os.tmpdir()`, and a test shows a connection attempt fails.

The smoke test is opt-in (`PELEGATE_SMOKE=1`). It starts a private core with `HC_SESSION=pelegate-smoke-<pid>-<rand>`, `HC_SOCKET` under a temporary directory, the XDG variables redirected, and a temporary pi agent dir; refuses to run if the resolved socket equals the user's default or inherited one; records the core pid from `server.status`; and on teardown runs `hc server stop`, asserts the pid is gone, and kills it and any recorded child pids if not. A faux model-provider extension (registered through pi's `registerProvider`) removes the need for credentials. The scenario is delegate, child result, steer, `await_owner` and reply, stop, resume.

## 8. Worked example: adding a tool and a message kind

To add a tool such as `list_agents`: create `src/tools/list-agents.ts`, about 40 lines (the shape below is abridged; the real file also formats the listing):

```ts
export const listAgents: ToolDef<{}> = {
  name: "list_agents",
  label: "list agents",
  description: "...",
  parameters: Type.Object({}),
  execute: async (_p, ctx, signal) =>
    fromOutcome(await ctx.services.inspection.listAgents(signal), format),
};
```

Then add one line to `src/tools/registry.ts`, one H3 entry to `docs/tools.md` and one bullet to the skill's tool reference (the docs parity test fails without them). Only if the service method is new, add it to `InspectionService` in `ports/services.ts` and to `services/inspection.ts` with a unit test against the fake `hc` and a temporary store. Backend, store, core and the roots do not change.

To add a message kind: create `src/kinds/<kind>.ts` with its schema, storage strategy and delivery policy, and add it to `kinds/registry.ts`. If the delivery is an existing pattern (for example, owner-to-child injection), no handler is needed.

## 9. Work breakdown

Status: phases 0 to 3 are built and merged (scaffold, settings, checks, ports, `hc` client, fake `hc`, store, kinds, definitions, core, services and the tool, command and widget adapters). The composition roots (T4.1, split between wiring and this documentation set), the smoke test and the peers root wiring remain.

Each task owns disjoint files and ships its own tests. Workers export their definitions but do not edit registries: the lead adds every registry line at integration. T0.2 built the settings module with a fragment for every domain in `settings/sections/`; later tasks add keys to their own domain's fragment only (hc with T1.2, mailbox, evidence and lock with T1.4, health with T1.6, launch and delegation with T2.1, inspect and transcript with T2.4, ui with T3f, peers with T6.1). The live `hc` spike (T0.4 in the original plan) is finished and its findings are folded into section 4.

- **T0.1 Scaffold** (done). Package, tsconfig, lint and format config, `LICENSE`, `NOTICE`, README stub, `scripts/test-env.mjs` with the isolation of section 7. Done: `npm ci`, typecheck and an empty test run pass.
- **T0.2 Settings** (done). Owns `src/settings/` (schema composer, `resolve.ts`, `sources.ts` with `fileReaders`), the `docs/settings.md` generator and the `/pelegate-settings` row formatter. Done: tests for defaults, bound errors, precedence, project-only-when-trusted, `projectOverridable`, and reading both settings files; `docs/settings.md` regenerates without diff.
- **T0.3 Checks.** Owns `scripts/check-*.ts`, fixtures and `check.mjs`. Done: `npm run check` passes on the scaffold and every failing fixture demonstrably fails.
- **T1.1 Ports and registries.** After T0.2 (needs the settings types). Owns `src/ports/`, the empty three `registry.ts` files, `adapters/pi-tools.ts`, `pi-commands.ts`, `node-clock.ts`, and the fake `Clock`/`IdGen` in `test/support/`. Done: typecheck and layer check pass, and the lead has reviewed and frozen `ports/services.ts`.
- **After T1.1, in parallel:**
  - **T1.2 hc client.** Owns `backend/hc-endpoint.ts`, `hc-rpc.ts`, `hc-client.ts`. Done: tests against an in-process `node:net` server covering timeouts, error kinds, two connections, reconnect, `missed` resnapshot, the heartbeat watchdog (fake `Clock`), endpoint precedence and length validation, the `hello` method check, and the `PELEGATE_TEST` socket guard failing a real connection attempt.
  - **T1.3 Fake hc and contract tests.** Owns `test/support/fake-hc.ts`, `test/contract/`, `scripts/refresh-hc-schema.ts`, and vendors the schema captured from the installed 0.1.23 binary as `test/fixtures/hc.openrpc.json`. Done: section 7's contract checks, including negative controls.
  - **T1.4 Store and kinds.** Owns `src/store/` and `src/kinds/` (except the peer kind). Copies lock, storage, mailbox and errors; adds sequence-numbered filenames and the dedupe state. Done: ported herdsman mailbox, lock and storage tests pass with the scope and terminal renames; lock literals lifted.
  - **T1.5 Definitions.** Owns `src/definitions/` and the `DefinitionSource` adapter. Done: ported definition tests pass with coordinator handling removed.
  - **T1.6 Core.** Owns `src/core/`. Done: pure tests with the fake `Clock` for state transitions, correlation, delivery policy, health timers and depth.
- **Phase 2, services** (after T1.1, store and core interfaces; parallel). Done for each: tests with fake `hc`, a temporary store and the fake `Clock`, covering the herdsman test scenarios (controller api, lifecycle, recovery, agent runtime) as a checklist, not the herdr-shaped fixtures.
  - **T2.1** `services/delegation.ts`, `launch.ts`: also abort-signal rollback, the label set at `run`, launch-failure rollback, and the concurrent-child cap.
  - **T2.2** `services/messaging.ts` (including the owner-side watcher), `adapters/pi-notifier.ts`.
  - **T2.3** `services/child-runtime.ts`, `adapters/pi-child-session.ts`: also dedupe by record id and ordering by sequence.
  - **T2.4** `services/status-tracker.ts`, `recovery.ts`, `inspection.ts`: also stop with descendants, recovery by label, retention garbage collection and orphan expiry.
- **Phase 3, adapters** (after the T1.1 freeze; parallel with Phase 2; against stub services). Done for each: a test registering the definition against a fake pi, with schema snapshots and result formatting.
  - **T3a** `delegate-agent.ts`, `resume-agent.ts` (settings-dependent schema).
  - **T3b** steer, interrupt, reply, stop.
  - **T3c** inspect, transcript, read-evidence, list-agents.
  - **T3d** `child-tools/*`.
  - **T3e** `commands/*` (`/pelegate`, `/pelegate-settings`).
  - **T3f** `ui/` (owner widget, child widget, copied presentation helpers). Also done when a render snapshot test matches pi-herdsman's own widget output for the same agent states.
- **T4.1 Composition roots.** Owns `index.ts` and `runtime/*`. The registry lines are already in place; `docs/tools.md`, the skill and `test/docs-parity.test.ts` were written as a separate documentation task. Done: `npm run validate` is green.
- **T5.1 Smoke.** After T4.1. Owns `scripts/smoke.ts`. Done: `PELEGATE_SMOKE=1 npm run smoke` passes with the isolation guard.
- **T6.1 Peers.** After Phase 2; may overlap Phase 4. Owns `services/peers.ts`, `tools/list-peers.ts`, `message-peer.ts`, `kinds/peer-message.ts`. Done: unit tests plus a two-session smoke scenario.

## 10. Risks and reopen triggers

Each risk lists the mitigation and the trigger to revisit.

1. **`hc` is a preview release and may drift.** We use only the RPC, pinned by the contract fixture, assert generation 1 and the method list at `hello`, and never parse CLI text. Reopen when the live schema diff fails or the generation changes.
2. **Children dying with the owner's terminal.** `childrenOutliveOwner` defaults to true, `parent` is still set for the tree, and recovery uses labels. Reopen if an `hc` release changes `outlive_parent` semantics.
3. **pi's OSC 7501 may arrive late or not at all.** The mailbox lifecycle is primary and `PI_PROGRAM_STATUS=1` is passed. Reopen if blocked or error kinds (not yet exercised) prove unreliable.
4. **Core not running.** Fail fast with `hc server start`. Reopen if users ask for auto-start.
5. **Owner outside `hc`.** Delegation works without a parent; peers are unavailable with an explicit message.
6. **Double extension load.** Per-instance guard, child root wins, released on shutdown. Reopen on any `/reload` regression.
7. **Rewriting the controller can drop subtle herdsman invariants** (unacknowledged-request recovery, context retirement, fan-in budgeting). Mitigation: port the herdsman test scenarios as the Phase 2 checklist.
8. **Project settings as an attack surface.** Section 5 restricts project overrides; reopen if a new key can change what executes.
9. **At-least-once delivery produces duplicates** unless dedupe fails. The processed-id set and its tests are the guard; reopen on any duplicate-delivery report.
10. **Mailbox growth.** Retention and orphan expiry bound it; reopen if disk use becomes a complaint.
11. **Socket path length** over 108 bytes breaks the core; the resolver reports it. Reopen if long `HC_SESSION` names are common.
12. **TypeScript 7 lacks a usable compiler API for the checks.** The checks use oxc-parser as a dev-only dependency.
13. **Registry merge contention.** The lead owns all registry lines.
14. **Not yet exercised against `hc`:** parent-note typing when `no_notify` is false, blocked and error status kinds, framed mode, and a real model turn (smoke uses a faux provider).

15. **Runaway or hung children spend money or block silently.** Per-assignment turn and wall-clock ceilings interrupt the child and notify the owner, and blocked-at-prompt attention reports a screen excerpt; neither kills. Reopen if a child is found burning budget without tripping either.

## 11. Open questions and deferred work

Still open, with the current behavior:

- **Peer wiring.** `list_peers`, `message_peer`, the `peerMessage` kind, `PeerServiceImpl` and the file inbox collector are built and registered, and documented in `docs/tools.md` and the skill. What remains is composition-root wiring of `PeerService` (and hiding the tools in children), which the roots task owns. Trigger: the roots land; the two-session smoke scenario then decides whether this closes.
- **Whether idle settled children should free capacity.** Capacity counts live, unsettled children only (section 3, step 1), so a settled child that is still running holds no slot. Reopen if users want a separate cap on resident children.
- **Usage reporting** (`TODO(status-usage)`, P2). Rows show context percentage only, with no token or cost totals.
- **Not yet exercised against `hc`** (risk 14), and the smoke scenario is not built.

Deferred to `TODO.md`: ssh peer transport, `hc` keep/resume, `hc` parent notes as a transport, and auto-starting the core. Lower-priority in-code `TODO(tag)` notes (P3) sit at the exact spot they affect; search `src/` for `TODO(`.
