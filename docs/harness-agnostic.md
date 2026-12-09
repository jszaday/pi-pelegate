# Harness-agnostic pelegate

This document proposes how pelegate stops being "a pi extension that also has a CLI" and becomes a **runtime** (delegation, messaging and the shared stores) with **thin adapters** that attach it to a **harness**, meaning the coding agent program a session runs in (pi today, Claude Code in progress, others such as Codex later). It is the basis for deciding the package and repository split, and it is written to be decided from: it opens with what is still unknown, states the target boundary, then takes each consequential decision with alternatives, precedent, risks and a falsifiable trigger to reopen it. Cheap decisions get one line. Terms are defined where they first appear; `docs/design.md` defines the rest (mailbox, kind, bootstrap, scope, composition root, `hc`).

## 1. Uncertainty ledger

Ranked by how much each could change the design. "Retired" means measured or read in code; "scheduled" names the cheapest experiment; "accepted" says why carrying it is safe.

| #   | Unknown                                                                                                                                                                                                                                                                                                   | Status                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Can the child-side seam (`ChildSession`, `Notifier`) be met by a harness whose runtime is not inside the agent process, keeping at-least-once delivery, settle detection and abort? pi runs pelegate in-process; Claude Code reaches it only through an MCP server process plus hook processes (issue 3). | Scheduled. The parallel lead's Claude-child and Claude-owner work (section 10) is the experiment: one delegated Claude child, one duplicate-delivery case and one crash-between-inject-and-ack case. Until it reports, section 3 treats the seam as adapter-owned and does not freeze its shape.                                                                                                                    |
| 2   | Do records, settings snapshots and versions tolerate a pi and a Claude adapter at different releases?                                                                                                                                                                                                     | Partly retired, and the answer is no. Read in code: every kind schema and the settings schema set `additionalProperties: false`, the child compares `RECORD_VERSION` for equality, and it also refuses any owner whose `pelegateVersion` differs (`services/child-runtime.ts`). Any added field or setting breaks an older reader. Section 8 fixes this; the compatibility matrix test that proves it is scheduled. |
| 3   | Do stored records contain absolute paths or pi-specific values that make moving the data root unsafe?                                                                                                                                                                                                     | Partly retired. Mailbox directories are `sha256(scopeId, label)`, independent of the root path, and the settings snapshot has no paths. Running children hold `PELEGATE_MAILBOX` as an absolute path. Scheduled: a one-off scan of every record schema for path fields (the echo's `cwd` and `sessionFile` are candidates).                                                                                         |
| 4   | What reports a Claude child's status to `hc`? pi prints OSC 7501, an escape sequence `hc` turns into `status` and `turn` events; Claude Code prints none that we know of.                                                                                                                                 | Scheduled, in the parallel lead's section. Fallback if none: the mailbox lifecycle stays primary (already design.md section 3), and settle comes from Claude's `Stop` hook.                                                                                                                                                                                                                                         |
| 5   | Does losing `promptSnippet` and `promptGuidelines` (pi prompt surfaces with no MCP counterpart) degrade tool use?                                                                                                                                                                                         | Scheduled: run the same peer scenario on Claude with descriptions alone, then with the guidance folded into the tool description or a skill. Accepted until measured: descriptions already carry the contract.                                                                                                                                                                                                      |
| 6   | Does a published runtime package work when consumed from `node_modules`? Node does not strip TypeScript types under `node_modules` (`docs/cli.md`), and the repo has no build step.                                                                                                                       | Read in docs, not yet reproduced. It decides section 7.                                                                                                                                                                                                                                                                                                                                                             |

## 2. Where the runtime is pi-shaped today

The evidence, from the code and `TODO.md`, in one place so the boundary below can be checked against it.

- The data root is `<piAgentDir>/pelegate`, and `resolveAgentDir` in `cli/config.ts` re-implements pi's rule because the CLI may not import pi (`TODO(cli-data-root)`).
- Settings come from the `pelegate` key of pi's `settings.json`, global and project, with a trust check that is pi's (`adapters/pi-settings.ts`).
- Service errors name pi: `PeerServiceImpl.#unavailable` says run `/reload`, start pi inside an `hc` terminal, ask the user to restart pi (`TODO(cli-peer-service-pi-wording)`). Tool descriptions and `PEER_GUIDANCE` say "pi sessions" and promise automatic delivery that Claude Code lacks (`TODO(mcp-tool-wording)`).
- `SelfIdentity` documents its `sessionId` as the pi session id and carries `agentDir`, `scopeId`, `depth` and `role`; `CommonDeps` carries it to every service; `ToolContext` requires all four owner services, so the MCP adapter passes throwing placeholders for three of them.
- pi validates tool arguments before `execute`, so `ToolDef.execute` trusts its params; the MCP adapter must re-validate with typebox, which makes it the only CLI layer allowed to import typebox.
- `ToolDef` carries `promptSnippet`, `promptGuidelines`, `exposure` and an `enabled` gate that pi implements with `setActiveTools`; MCP has none of these.
- `PeerServiceImpl.start` returns silently when peers are unavailable, so a harness that fails to start the service learns nothing.
- `launch.piCommand`, `--extension`, `--session-id`, `--session`, `--approve`, `PI_CODING_AGENT_DIR`, `PI_PROGRAM_STATUS` and OSC 7501 are pi's launch and status contract, written into `core/launch-args.ts`, `services/launch.ts` and the environment contract.
- `packageVersion()` is copied in `index.ts` and `cli/main.ts`.

The layer rules already point the right way: `core/`, `services/`, `store/`, `kinds/`, `backend/` and `settings/` never import pi (`scripts/layers.config.ts`). The coupling is in vocabulary, identity, defaults and a few port shapes, not in imports. That makes the boundary mostly a matter of naming, moving and narrowing, which is why the migration in section 9 is small steps.

## 3. The target boundary

The **runtime** is everything whose behavior must be identical whichever harness is in use, because two harnesses share it through the disk and `hc`. The **adapter** is everything that must be different. The test for membership is: if a pi session and a Claude session disagreed on it, would they fail to interoperate?

The runtime owns:

- the protocol: record schemas, the kind registry, mailbox layout, sequencing, the processed-id set, the sender envelope, result refs (design.md section 2.3);
- the stores: mailbox, evidence, peer inboxes, locks, retention and garbage collection;
- the services: delegation, messaging, inspection, peers, recovery, status tracking, child runtime, and the pure `core/`;
- the `hc` backend and its endpoint resolution;
- the settings schema, its resolution and the child snapshot (not where the files live);
- the tool and command definitions as data (`ToolDef`, `CommandDef`), their neutral descriptions, and the neutral failure vocabulary of section 6;
- the data root rule of section 4 and the identity model of section 5.

A harness adapter owns:

- how tools and commands are registered and hidden (`pi.registerTool` and `setActiveTools`; an MCP `tools/list`; a Codex equivalent), including argument validation and name-collision handling;
- how a message reaches the model, and how an idle session is woken: `pi.sendMessage` with `triggerTurn`; a Claude `asyncRewake` hook exiting 2; the receipt semantics of each;
- the session identity source and its lifecycle events (`/new`, `/clear`, `/resume`, fork);
- settle detection: pi `agent_settled`, Claude `Stop` hook;
- the launch argv and environment for a child of that harness, resume arguments, and how a definition's tools, skills, model and thinking level translate;
- definition sources (skills, context files, frontmatter parsing) and bundled definitions for that harness;
- prompt surfaces: `promptSnippet`, `promptGuidelines`, a bundled skill, an `AGENTS.md` or `CLAUDE.md` fragment;
- which settings files it contributes (section 5), and how it renders a neutral action as text (section 6).

### 3.1 Two hosting modes

pi hosts the runtime inside the agent process: services keep in-memory state (watchers, coalescer, status tracker) for the life of the session. Claude Code cannot: the runtime would live in the MCP server process that Claude spawns, and in short-lived hook processes, with the store as the only shared state. The boundary must therefore not assume that a service outlives a single call. This is mostly true already, since the mailbox is authoritative and recovery rebuilds everything from labels and records, but two things are not: the owner watcher assumes a long-lived process to hold notices and run the coalescing window, and the per-session peer watch is currently a one-message process with a lock. The decision is to treat both as hosting concerns of the adapter (an **embedded** host runs services for the session's life; a **sidecar** host runs them for the life of whatever process it has), and to add no runtime feature that needs a process the sidecar cannot supply. Reopen if ledger row 1 shows the sidecar cannot give ack semantics at least as strong as the embedded host; then at-least-once delivery would need a new acknowledgement stage in the protocol.

### 3.2 The `HarnessAdapter` port

One adapter object per harness, constructed by that harness's composition root and injected into the runtime. It replaces today's scattering of pi types across `Notifier`, `ChildSession`, the pi registration modules and the launch builder. Shape, as a sketch to review and not a frozen contract:

```ts
interface HarnessAdapter {
  info: HarnessInfo; // id ("pi", "claude-code"), display name, version, vocabulary
  capabilities: HarnessCapabilities;
  tools: ToolHost; // register(defs, makeCtx), refresh(gate), validates?
  owner?: OwnerFacet; // Notifier plus wake: deliver(notice, onDelivered, onFailed)
  child?: ChildFacet; // inject, abort, isIdle, onSettled, model, appendEntry
  session: SessionSource; // current SessionRef, lifecycle events, session file
  launch: LaunchVariant; // see below
  definitions: DefinitionSource; // exists today
  settings: SettingsLayers; // extra layers this harness contributes
  prompts?: PromptSurfaces; // snippet, guidelines, skill text
}
```

`HarnessCapabilities` is a declared record the runtime reads instead of probing the harness by name: how the harness wakes an idle session (`native`, `hook`, `none`), whether it validates tool arguments before `execute` (so the runtime knows whether to validate), whether it can hide a registered tool, how settle is reported (`event`, `hook`, `poll`), whether sessions resume by id or by file, and whether it supports a trust model for project settings. A `LaunchVariant` is the child-side half: `build(plan) -> { argv, env, cwd }`, the resume variant, and the names of the environment variables that must survive `launch.cleanEnv`. It is owned by the adapter of the harness being launched, not of the owner: a pi owner delegating to a Claude child calls the Claude adapter's `LaunchVariant`. The owner side therefore holds a registry of launch variants keyed by harness id, and the bootstrap records which harness the child runs.

Decision: one port object with optional facets, not many independent ports. Alternatives: (a) keep today's separate ports (`Notifier`, `ChildSession`, `DefinitionSource`) and add siblings for launch, tools and identity; (b) one fat interface that every adapter must fully implement. The separate-ports form is what the layer rules already enforce and is cheaper to migrate to, so the object is a bundle of the existing ports plus the new ones, optional facets exist because a harness may be owner-only or child-only (the CLI today is peers-only, with no child facet), and (b) is rejected because it forces stubs, which is how `ToolContext` ended up with throwing placeholders. Precedent: LSP and MCP use declared capabilities rather than version probing; pi's own `ExtensionAPI` is a facet bundle. Risk: the bundle becomes the new god object. Reopen if more than one facet needs knowledge of another harness's adapter internals, which would mean the split is wrong.

`ToolContext` narrows in the same step: services become optional per context (`ToolContext` carries only the services a tool declares it needs, and a tool states them), rather than all four owner services. This is a port change, so it is one step of its own (section 9).

## 4. The neutral data root and its migration

On-disk layout is the most expensive thing to reverse here, because it holds live mailboxes of running agents and because two installs at different versions read it concurrently. It gets the full treatment.

### 4.1 Where the root lives

The current root is `<piAgentDir>/pelegate/`, with `mailboxes/`, `peers/`, `evidence/` and `locks/`. Options:

- Keep it and let every harness read pi's directory. Zero migration; the Claude adapter writes into a pi directory that may not exist on a machine without pi, and a user who removes pi loses Claude's state. Rejected as the long-term answer, kept as the compatibility default.
- `$PELEGATE_DATA_DIR`, else `$XDG_STATE_HOME/pelegate`, else `~/.local/state/pelegate`. Precedent: `hc` already resolves its endpoint through `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and a state directory fallback (design.md section 4.1), so pelegate and `hc` agree on conventions; XDG state is the category for logs, history and data that can be deleted without losing user work, which is what retention already assumes. Recommended.
- `~/.pelegate`. Simple and discoverable, but a dotdirectory in `$HOME` against the platform convention `hc` follows. Rejected.
- Per-harness roots joined by a registry. Rejected: peers and cross-harness delegation exist precisely to share one tree.

One resolver, `resolveDataRoot(env, home, fs)`, in the runtime, is the only code that decides the root; every adapter and the CLI call it. The pi adapter stops re-implementing pi's directory rule for this purpose.

### 4.2 Migration without orphaning mailboxes

A mailbox is a directory named by a hash of its scope and label, so the directory names do not depend on the root and need no renaming. What can orphan state is two code versions, or a live child, disagreeing about where the root is. The rule is therefore decided by the state of the disk, deterministically, identically in every adapter:

1. If `PELEGATE_DATA_DIR` is set, use it.
2. If the neutral root exists and the legacy root `<piAgentDir>/pelegate` does not, use the neutral root.
3. If the legacy root exists and the neutral root does not, **adopt it in place**: keep using the legacy directory, even from a Claude-only adapter, and write nothing to the neutral location.
4. If neither exists, create the neutral root.
5. If both exist, refuse to start with cause (two data roots, naming both) and action (run `pelegate migrate`, or set `PELEGATE_DATA_DIR` to the one to keep). Never merge automatically.

Nothing is moved by an upgrade, so an upgrade can never orphan a mailbox or break a live child, whose `PELEGATE_MAILBOX` still points where it did. State 5 is reachable only when a pre-resolver pi release creates the legacy directory after a newer adapter created the neutral one; it fails closed with a message instead of silently splitting peers.

Moving is an explicit, separate command, `pelegate migrate`, for users who want the legacy directory gone. It refuses unless no live `pelegate.*` terminal exists in `hc` and no process lock in `locks/` names a live pid, takes a lock on both roots, moves the tree (`rename` when on one filesystem, otherwise copy, verify by listing and sizes, then delete), and leaves a tombstone file `MOVED` at the legacy path holding the new path, which new adapters follow and old ones ignore harmlessly. Garbage collection already resolves real paths and refuses symlinks and anything outside the root (design.md section 2.3), so the migration does not use a symlink and the safety rule is untouched.

Alternatives considered for the move itself: automatic move at first start (fast to converge, but races a running pi on the old version and any live child holding the old path); a symlink from the legacy path to the new root (fewer states, but the collector refuses symlinks, so an old version would stop collecting, which is silent failure); copy and dual-read (two writers, no clean cutover). Adopt-in-place with an opt-in move was chosen because it is the only variant with no state in which a running process loses its data.

Risks: a user ends with the legacy root forever, which is harmless, and `docs/` must then describe both; a pre-resolver pi release plus a new Claude adapter can create state 5; the cross-device copy path is the one place data could be lost, so `migrate` verifies before it deletes and the legacy tree is not removed until verification passes. Falsifier: reopen if state 5 is reported in more than one real install (then a lock-protected automatic claim would beat the refusal), or if the scan in ledger row 3 finds an absolute path stored in a record (then `migrate` needs a rewrite pass and must not be offered until it exists).

## 5. Settings source and identity

### 5.1 Settings

The settings schema, defaults, bounds, cross-field rules and the child's snapshot stay in the runtime. What changes is where values come from. Today: defaults, then pi's global `settings.json` key `pelegate`, then the trusted project's `.pi/settings.json` for project-overridable keys. The CLI reads the global file only.

Proposal: a neutral global file, `$XDG_CONFIG_HOME/pelegate/settings.json` (else `~/.config/pelegate/settings.json`), whose top level is the settings object itself, and an optional project file `<cwd>/.pelegate/settings.json` under the same project-overridable rule. Each adapter may contribute **extra layers** through `SettingsLayers`, placed between the defaults and the neutral file: the pi adapter contributes pi's `settings.json` key `pelegate` and its `.pi/settings.json` under pi's trust predicate, so existing users change nothing. Precedence, lowest first: defaults, adapter layers, neutral global, neutral project (trusted and overridable keys only), then the owner's snapshot for a child. The trust predicate is injected per adapter, which keeps `settings/` free of any harness; a harness with no trust notion declares `trust: none` and its project layer is read only when the neutral project file's directory is explicitly trusted by a setting in the neutral global file.

Settings keys that are pi-named (`launch.piCommand`, `launch.approveProject`) move under a per-harness section, `harness.<id>.command` and so on, with the old keys read as aliases and reported as deprecation issues through the existing issue channel. Alternatives: keep reading only pi's file (no work, but the CLI and Claude adapter keep a pi dependency and a user with no pi has no place to put settings); read Claude's `settings.json` as well (rejected: that file belongs to Claude Code and rejecting or ignoring unknown keys there is Claude's behavior, not ours to rely on; ledger it if a user asks). Risk: a user edits one file and is confused when another wins; mitigated by `/pelegate-settings` and the CLI equivalent printing each value's source, which exists. Falsifier: reopen if a harness needs per-harness values for more than the launch section (then adapter-contributed schema fragments are warranted rather than aliases).

### 5.2 Identity

`SelfIdentity` today is "this pi process": its `sessionId` is a pi session id, `agentDir` is pi's, and `role`, `scopeId` and `depth` come from pi-side contract variables. The neutral model:

- A **session** is whatever the harness calls one conversation instance. Its id, `SessionRef { harness, id }`, is an opaque string that satisfies the store's id charset rule (the one `PATH_UNMANAGED` already enforces), because ids are path components in `peers/<id>/inbox` and inputs to the mailbox hash. The harness id travels in records and labels, not in the directory name, so no on-disk name changes.
- The **peer id** others address is the session id as today; the display name defaults per harness (`claude-<terminal>`, as the CLI already does).
- `scopeId` stays "the root owner's session id", set by the root of the tree, and children inherit it. `depth` and `role` stay. `agentDir` leaves `SelfIdentity`; the pi adapter keeps it privately.
- `sessionFile` becomes an optional adapter detail (`SessionSource`), since `SessionReader` reads pi's JSONL format and a Claude transcript has another one; `read_agent_transcript` therefore needs a per-harness reader selected by the harness recorded in the child's state. Until a Claude reader exists, that tool reports the harness as unsupported with cause and action.

Across `/clear`, `/new`, resume and fork, the rule is the one pi already follows: a new id is a new peer; the same id after resume is the same peer. Messages sent to a previous id are not lost, but they are not forwarded either, and `TODO(hook-clear-inbox)` records that. The proposal for that item, unproven: when a `SessionStart` with source `clear` arrives, the adapter reads the `pelegate.peer` label still set on its own `hc` terminal (the hook already leaves it in place), takes that as the previous id, and asks a new store method to move unprocessed inbox records to the new id. The terminal's label is the only place the previous id exists, since the hook payload lacks it. Forwarding is limited to `clear`, not to a fresh start in a reused terminal, because forwarding to an unrelated successor would deliver a message to a session it was never meant for. Reopen if a reused terminal can carry a stale label under `clear`, or if the label is not reliably present at `SessionStart`; either would make the previous id unknowable and the item should stay a documented limit.

Decision on name collisions between harnesses: none handled, because ids are UUID-shaped in both known harnesses and a collision would need two sessions to draw the same one. Reopen if a harness appears with short or user-chosen ids.

## 6. Neutral wording

The problem has two halves. Descriptions and guidance are written for pi readers. Failures carry an action sentence naming a pi command. The second is harder, because a failure can cross a harness boundary: a child's `StartupFailure` is written into the mailbox by one harness and read by the owner in another, so a text rendered in the writer's vocabulary is wrong for the reader.

Proposal: a failure keeps its `code` and `cause`, and the `cause` text must not name a harness (it says "this session"). The `action` becomes a small structure, `{ id, args }`, where `id` comes from a closed list that the runtime defines, for example `reload_runtime`, `restart_session_in_hc`, `set_setting{key}`, `use_owner_channel`, `shorten_message`, `retry`. A runtime default renderer turns each id into neutral prose ("Restart the session so it picks up the change"). An adapter may override the rendering through `HarnessInfo.vocabulary`, so pi says "run `/reload`" for `reload_runtime` and Claude Code says "restart Claude Code, since MCP servers and hooks load at launch". Whoever displays the failure renders it, which is what makes cross-harness records correct. The persisted form carries the id, not the sentence.

Alternatives: (a) templated strings with a harness noun injected at construction (`${vocab.reload()}`), which leaves `Failure` unchanged and is the smaller edit, but freezes the writer's wording into records that another harness reads; (b) neutral prose only, no per-harness text (fewest moving parts, but "run /reload" is genuinely the right instruction in pi and the tool loses precision); (c) action codes as above. Precedent: RFC 9457 problem details separate a machine `type` from a human `detail`; gettext message ids separate the message from its rendering. Chosen because only (c) is correct for records that cross harnesses, and the closed list is small. Risks: every `fail()` call site changes; the mechanical step is large but local and covered by one test that scans service sources for harness names and slash commands, with a fixture that must fail. Falsifier: if the closed list grows past a dozen ids, or an id needs free text in `args`, the ids are strings in disguise and (a) is the simpler design; reopen then.

Tool descriptions become neutral in the same way. A description is runtime-owned neutral text. A delivery promise ("replies arrive automatically as messages") is not a fact the runtime can assert: it is a capability, so the description is assembled from neutral text plus a capability-dependent sentence taken from `HarnessCapabilities.wake`. `promptSnippet` and `promptGuidelines` stay on `ToolDef` as optional data the pi adapter uses and the MCP adapter ignores, unless ledger row 5 shows they matter, in which case the MCP adapter folds the guidelines into the description. One line each: the harness's display name is substituted into a neutral template by the adapter; the bundled skill `pelegate-guide` stays harness-agnostic text, with per-harness appendices.

`PeerServiceImpl.start` returning silently is a defect for any harness that is not pi, because the adapter cannot tell "not started" from "started". Decision: `start` returns an `Outcome` carrying the unavailability failure, and the adapter decides whether to surface it (pi stays quiet when `hc` is absent; the Claude sidecar reports it on stderr). One step, one variable, and it needs no design to ratify it.

## 7. Packaging

Today there is one package, `@jszaday/pi-pelegate`, which is both the pi package (the `pi` field in `package.json` names the extension and skill directory) and the `pelegate` bin. Source is TypeScript run directly by node with no build, and node does not strip types under `node_modules`, so `pelegate` runs from a checkout or a link but not from a copy installed into `node_modules`; pi loads the extension through its own loader, which is why the pi path works. Options:

- **A. One package, one repository, strict internal layers.** The runtime and each adapter are directories (`src/runtime`, `src/adapters/pi`, `src/adapters/claude`) with `exports` subpaths, and `scripts/layers.config.ts` forbids the runtime from importing an adapter or any harness package. Cost today: low, and the layer checker already exists. Pros: one version, no skew by construction, one place for the compatibility tests, no publish pipeline change. Cons: a pi user installs Claude adapter files and the reverse; a Claude-only user must clone the repository, as the CLI already requires.
- **B. npm workspaces monorepo**: `@pelegate/runtime`, `@pelegate/pi`, `@pelegate/claude` and a `pelegate` CLI package, one repository. Pros: adapters version and ship independently, third parties can depend on the runtime alone, boundaries are enforced by package manifests as well as the layer checker. Cons: an installed runtime lives under `node_modules`, where node will not run TypeScript, so B needs a build step that emits JavaScript, which is a new build step the project rules say to discuss; version skew becomes real, so the protocol rule of section 8 becomes load-bearing rather than defensive.
- **C. Separate repositories.** Pros: independent ownership and release. Cons: every protocol change becomes a coordinated multi-repo change, the shared test fixtures and the `hc` contract fixture must be published or vendored, and nothing today needs it.

Recommendation: A now, structured so B is a move rather than a rewrite. The change that earns this is the layer rule, not the package manifest: adding "runtime imports no adapter" to `layers.config.ts` and the `exports` subpaths delivers the boundary, and everything B would add (independent release) is unneeded until there is a second release cadence. Triggers to move to B: a Claude Code or Codex change forces an adapter release that the runtime has no reason to ship (first such event), or someone outside this repository wants to depend on the runtime, or the project adopts a build step for any other reason. Trigger to move to C: a second maintainer group owns an adapter. The package name `pi-pelegate` and the repository name embed "pi"; renaming is a B-time cost (pi installs by git URL and package name) and is deferred with B. Falsifier for A: a protocol-compatibility regression that the single-version assumption would have hidden (an adapter and runtime at different versions inside one install cannot happen in A, so A would not catch it); the matrix test of section 8 covers that gap before B.

## 8. Protocol versioning

Today compatibility is binary and strict: the child refuses to start if `RECORD_VERSION` differs from the bootstrap's, and also if the owner's `pelegateVersion` differs at all, and schemas reject unknown properties, so even a patch release that adds a field breaks a mixed pair. Delegation between a pi owner at one release and a Claude child at another, or two peers at different releases, is therefore impossible. The rule that fixes it:

- The runtime defines `PROTOCOL = { major, minor }`. A record written to a mailbox, a peer inbox or a bootstrap is stamped with `protocol: { major, minor, minReader }`, where `minReader` is the lowest minor that can interpret that record correctly.
- A reader accepts a record when `major` equals its own and its own `minor` is at least `minReader`. A greater `minor` is accepted and logged at debug level.
- Within one major, changes are additive only: new optional fields, new kinds, new settings keys with defaults. A reader ignores unknown fields instead of rejecting them (the schemas move from `additionalProperties: false` to tolerant reads, while writers still emit only known fields, so a typo is caught on write). Anything else, including removing or retyping a field, changing a filename pattern or an acknowledgement rule, bumps `major`.
- An unknown **kind** in a mailbox is left unprocessed and reported once, never dropped, so an older reader waits for an upgrade instead of losing a message (at-least-once survives).
- `pelegateVersion` stops being a compatibility check. It is recorded for diagnostics and shown on a mismatch as a warning with cause and action. Settings snapshots are tolerant in the same way: an unknown key from a newer owner is ignored with an issue, and a missing key takes the child's default.
- The `hc` generation check is unchanged; it concerns `hc`, not pelegate.

Alternatives: pin exact versions across harnesses (today's rule; correct and unusable once adapters release independently); negotiation by handshake (accurate, but there is no connection to handshake over, the transport is files, so the version has to ride in the record); a bare integer (cheap, but gives no room to say "additive, safe to read"). Precedent: semantic-versioning discipline for formats (SQLite's file-format versions, protobuf's rule that unknown fields are preserved or ignored), and MCP's dated revisions, which the CLI already negotiates. Risk: tolerance hides a real mistake (a field a reader needed and ignored); `minReader` is how a writer says so. Falsifier: reopen if a minor-compatible change is ever found that an older reader mishandles silently; the test that guards this is scheduled with it: a fixture matrix of the previous release's records, read by the current reader and the reverse, with a negative control (a record with a higher `major`, and one with a `minReader` above the reader) that must be refused with a cause and an action.

## 9. Migration sequence

Each step ships alone, changes one variable, and leaves pi behavior unchanged. Steps 1 to 4 need no Claude evidence; step 5 onward depends on ledger rows 1 and 4.

1. **Protocol tolerance and stamping** (section 8). Change nothing else. Ship the compatibility matrix test. This is first because every later step creates version skew. Done when a pre-change record fixture is read by the new reader and the reverse is refused cleanly.
2. **Failure actions as ids** (section 6) with the default neutral renderer and pi's vocabulary reproducing today's exact strings. Done when a snapshot of every existing failure text is unchanged for pi, and the scan test for harness names in services passes.
3. **`PeerService.start` returns an outcome**, and `ToolContext` narrows so a tool declares the services it needs. Pure port changes; the CLI drops its placeholders.
4. **Neutral data root resolver** with the adoption rules of section 4.2, wired through pi and the CLI, and no `migrate` command yet. Done when pi and CLI test fixtures for all five states pass; state 5 refuses.
5. **`HarnessAdapter` and `HarnessInfo`**: introduce the object by wrapping the existing pi adapters, with `SelfIdentity.agentDir` moved into the pi adapter and `sessionId` documented as the adapter's `SessionRef`. No behavior change.
6. **Neutral settings file and adapter layers** (section 5.1), pi's layer included so nothing changes for existing users; old keys aliased.
7. **`LaunchVariant` extraction** from `core/launch-args.ts` and `services/launch.ts`, pi as the first variant, `harness` recorded in the bootstrap and state. This is where owner and child sides of the adapter meet.
8. **Layer rule and `exports` map** (option A of section 7): runtime imports no adapter; pi, Claude and CLI composition roots move under `adapters/<harness>`.
9. **Capability-driven descriptions and prompt surfaces** (section 6), after ledger row 5 is measured.
10. **Claude adapter facets** (owner and child) against the settled interfaces, using the parallel lead's evidence; `pelegate migrate` after the path scan of ledger row 3.

Reorder only with a reason recorded here: step 4 can move before step 2 if the data-root split is wanted sooner, because they touch disjoint files.

## 10. Evidence from the Claude delegation workstream

Reserved for the lead building Claude-child and Claude-owner delegation on another branch. Fill in, with the branch and commit each item comes from, and mark each as measured or inferred:

- Child side: how a request reaches a Claude child session, how the injection is acknowledged, how settle is detected (`Stop` hook or other), how abort works, and whether `hc` reports any status for it (ledger rows 1 and 4).
- Owner side: how owner notices wake an idle Claude owner and what the receipt means (ledger row 1).
- Launch: the argv and environment a Claude child needs (settings and hooks injected per launch, MCP configuration, definition translation), and what must survive `launch.cleanEnv`.
- Identity: session ids across `/clear` and resume as observed, and whether the `hc` terminal label carries the previous id at `SessionStart` (section 5.2).
- Anything that contradicts a decision above, with the section it reopens.

## 11. Decisions at a glance

| Decision   | Choice                                                                                                                                               | Reopen when                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Boundary   | Runtime owns protocol, stores, services, `hc`, settings schema; adapter owns registration, injection, identity, settle, launch, definitions, prompts | A facet needs another harness's internals                        |
| Hosting    | Embedded and sidecar both supported; no runtime feature needs a long-lived process                                                                   | Sidecar cannot match embedded ack semantics                      |
| Data root  | `$XDG_STATE_HOME/pelegate`; adopt legacy in place; explicit `migrate`                                                                                | State 5 in more than one install, or a stored absolute path      |
| Settings   | Neutral file plus adapter layers; pi keys aliased                                                                                                    | Per-harness values beyond launch                                 |
| Identity   | Opaque `SessionRef`; new id is a new peer; forward on `clear` via terminal label (unproven)                                                          | Label unreliable at `SessionStart`                               |
| Wording    | Closed list of action ids rendered by the displaying side                                                                                            | List exceeds a dozen or needs free text                          |
| Packaging  | One package, strict layers, `exports` subpaths                                                                                                       | Independent adapter release, external dependent, or a build step |
| Versioning | `{major, minor, minReader}`, additive within major, tolerant readers                                                                                 | A silent misread across minors                                   |
