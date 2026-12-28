# Design: owner approval for ungranted tool calls (#235)

Status: phase 2, built to this note. Where this note and `docs/design.md` disagree, `docs/design.md` wins; `docs/design.md` points here for the mechanism.

## Problem

A child runs with the tools its definition grants (`tools`, `excludeTools`, `noTools`, `noBuiltinTools`, emitted as pi's `--tools` and related flags). A call outside that set fails with "Tool X not found", so a child that needs one call outside its grant stops and asks in prose, and the owner cannot let that one call through. This feature adds a third state between granted and absent: **approval-gated**. The model sees the tool; each call is held while the owner decides; approval runs the real tool with the original arguments; denial returns the owner's reason as the tool's error result. With no gated tools configured, launch arguments, records and behaviour are unchanged (a parity test pins this).

## Configuration

A new definition frontmatter field, `approvalTools`, lists tool names that are gated for children launched from that definition. It composes with `+name`/`-name` like `tools` and takes exact names (no commas, and no wildcards but `"*"` alone, see "Everything the owner holds" below). pelegate adds each gated name to the child's active set (so pi registers it and the model can call it) and tells the child which names are gated through one launch variable, `PELEGATE_APPROVAL_TOOLS` (comma-separated; emitted only when the list is not empty). A name that is also granted (a plain or `+` entry of `tools`, or a required pelegate tool) or that appears in `excludeTools` is a definition error naming both fields: "granted" or "excluded" and "gated" cannot both hold. In the inherit mode (no `tools` field) the default set is not enumerable, so no check is possible; the gate keys on the call's name, so it holds such a call whether or not the tool is also active by default. No settings-level default list, and no "everything" mode that applies unless a definition asks for it: either would ship an opinion about tool sets (AGENTS.md, unopinionated defaults). A Claude Code definition with `approvalTools` is refused at launch (see Claude Code children).

How the names reach `--tools`: relative mode appends `+name`; explicit mode appends the name; inherit mode emits `--tools +name,...` (relative, so the default set is kept); `noTools` with an explicit list appends to the closed list. The `mcp__` placeholder and its exclusion (R4) are decided from the granted tools only, before gated names are appended, so a gated `mcp__x` neither adds nor removes the exclusion.

Settings (new section `approval`, typed schema, `docs/settings.md` regenerated):

- `approval.waitMs`: how long a held call waits for an answer before it is denied and the owner is told (default 10 minutes, 1 s to 1 h).
- `approval.argsMaxBytes`: largest argument payload (JSON bytes) routed for approval; larger calls are denied at once with the cause, so an owner never approves arguments it could not see (default 16 KiB, 256 B to 256 KiB).
- Cross-check: `approval.argsMaxBytes` plus a fixed 2 KiB record-envelope reserve must not exceed `mailbox.payloadLimitBytes`, which is itself at most `mailbox.protocolLimitBytes`, so a record that carries maximal arguments stays under both mailbox limits (`settings/schema.ts` CONSTRAINTS gains an optional `reserve` and a `lesserOnly` flag: only the new key is reset when the pair does not fit, and only when the user set it, so a user who tuned `mailbox.payloadLimitBytes` down keeps it and sees no new settings issue. The runtime then clamps the cap to the payload limit minus the reserve, `argsLimitBytes` in `services/child-approval.ts`). The arguments are stored as a JSON object in the record, not as an escaped string, so the record size is the envelope plus the argument bytes. A record the store still rejects (an unusually long tool name, a changed limit) denies the call with the cause instead of holding it.

## Everything the owner holds (#377)

`"*"` in one definition's `approvalTools` stands for every tool the launching owner holds that this child is not granted. It is an opt-in in that definition, not a default. `DefinitionCatalog.plan()` replaces it by exact names before anything else reads the list, so the arguments, the launch variable, the gate and the records see only names. A launch-argument builder that meets a raw `"*"` throws: passed through, it would grant every tool in `--tools` while the gate, which matches exact names, held none.

    gated = named entries
          + (the owner's active tools
             - every pelegate tool, by registered (prefixed) name
             - the child's grant: `tools` entries and patterns, required tools
             - `excludeTools`
             - `-name` entries beside "*")

- **Explicit `tools` only.** Without `tools`, or with only `+`/`-` entries, the grant cannot be listed, so the launch is refused with the cause and `list_agents` warns. This is judged on the composed definition and is not a validation error: a definition file that fails validation is skipped, or, over another definition, stops that name from being started, which is more than this case needs.
- **What the owner holds behind approval is included (#405).** An agent whose `bash` is gated by the root has `bash` in its active set, and `"*"` gates it for a child of that agent. The agent cannot approve such a call alone: its approval asks the root first (#403). Before that rule existed these tools were left out, because the agent could have approved them unasked.
- **"Holds" is pi's active set** (`getActiveTools`), not everything registered. Under pi's default MCP exposure (`codemode`) MCP tools are not in it, so `"*"` does not cover them; the set has `codemode` itself, and a gated `codemode` in a child that is granted no `mcp__` tool and has none gated by name reaches none, because the MCP exclusion stays. Name MCP tools to gate them; the child calls them through `codemode`, each held under its own name.
- **The set is taken at each launch and resume.** Tools the owner gains or loses afterwards change nothing until then. A live child keeps its list when its owner is resumed with a tool newly gated; its calls to that tool then pass up when the owner approves them (#403).
- **The bound is by name.** The owner's `bash` may be another extension's while the child runs pi's own. The child's registry is not known before the launch, so sources are not compared. A gated name nobody registers in the child is not shown to its model, and a call to it fails as "not found" before the `tool_call` hook, so the owner is not asked about it.
- **List edits.** `-name` beside `"*"` keeps that tool out; composition keeps the entry, because the names are not known yet. Whether `"*"` is in the list is settled before the edits are applied, so their order does not matter. `+name` ends the subtraction and gates the name like any named entry, whoever holds it; `-*` removes `"*"` and its subtractions. A plain list replaces everything, as for the other fields. `-name` in `tools`, `noTools` and `noBuiltinTools` only ungrant, so `"*"` then gates those tools; `excludeTools` keeps a tool out.
- **Refused owners and children.** A Claude Code owner cannot list its tools for a pi child, so `"*"` is refused there; a `harness: claude` child is refused for any `approvalTools`, before `"*"` is looked at.
- **The launch result says what it became**: the gated names, those among them the owner needs approval for itself, and the ones left out because their names cannot be passed on (a comma, space, `*` or leading sign). It is not stored.

## Mechanism on pi

pi offers two ways to hold a call (source-verified in `pi-coding-agent`):

1. **Gate (chosen).** The tool is active, and the child extension's `tool_call` handler, which pi awaits with no timeout, holds the call for gated names. Approve: return nothing and pi runs the real tool with the original input, so its result, streaming and abort behave exactly as a granted call. Deny or time out: return `{ block: true, reason }` and the reason becomes the error result the model sees. It works for built-ins, other extensions' tools and MCP tools alike, because it keys on `event.toolName`. The handler races the wait against `ctx.signal`, which pi fires on `session.abort()`.
2. **Stand-in tool.** Same name and schema, awaits approval, then calls the real `execute`. Only built-ins expose a reusable `execute`, and an extension tool with a built-in's name silently replaces it. Not used.

Probe evidence (faux provider in a real pi agent loop, no hc): a handler held 35 s; approve ran `bash` with the original arguments; a block reason reached the model as `isError`; `session.abort()` fired `ctx.signal`.

**One held call per child (R6).** pi preflights the sibling calls of one assistant message sequentially, so a held call delays its siblings and at most one request is held per child. The calls a codemode script makes with `ctx.executeTool()` go through the same hook, each under its own name, and parallel ones reach it together. A second request while one is pending is denied with a cause; there is no queue. After an answer, an expiry or a withdrawal the state field is cleared.

**Fail closed (R3).** The child root reads `PELEGATE_APPROVAL_TOOLS` from its environment record when the extension factory runs (a composition root may read it) and registers the `tool_call` handler only when the list is not empty. Until the runtime is ready, and after it stopped or when no approval service exists, the handler blocks every gated call with a cause. It never lets a gated name through because something is missing.

**Snapshot (R8).** The handler snapshots the call's input before holding. After an approval it compares the live input with the snapshot, and blocks with the cause when another handler changed it, so a change made during the hold is caught. Residual: a `tool_call` handler registered after ours runs later and could still change the input, and pi exposes no later point to compare again. The owner sees the arguments in full (they are capped by `approval.argsMaxBytes`, so nothing is truncated below what is approved).

## Records and lifecycle

Two new kinds, declared like the others (`kinds/*.ts` typebox schema, `KindDef`, port type in `ports/records.ts`). Kind names are camelCase like `ownerMessage`, file prefixes kebab-case.

- `approvalRequest` (child to owner, `to-owner`, `notify` injection, `wake: true`, retained until collected like `ask`): the record `id` is the approval id; `requestId` (the active assignment), `toolName`, `args` (JSON object), `expiresAt`.
- `approvalAnswer` (owner to child, `to-child`, new injection `answer`): `requestId`, `decision` (`approve`, `deny` or `revoke`), `approvalId` (approve and deny), `toolName` (revoke), `reason`, `scope` (`once` or `run`, approve only), `decidedBy` (the answering agent's id).

**Child state, no new lifecycle value (R1).** The held call is tracked by child state fields, not a lifecycle value: `pendingApproval` (`id`, `tool`, `expiresAt`), set before the wait and cleared after it, `approvalGrants` (run-scoped tool names) and `lastApproval` (`id`, `tool`, `outcome`: approved, denied, expired or withdrawn, `at`, `decidedBy`), which lets the owner refuse a late answer with the true cause. They are carried onto `AgentStatus.pendingApproval`. `core/agent-state.ts` presents a live agent with a pending approval and an active assignment as `blocked` (it waits for the owner and is not working), ahead of hc's activity (which says working while the call is held), and `list_agents` and the status rows spell it `awaiting-approval` with the tool, the approval id and the time left. `core/health.ts` `inactivity()` excludes a pending approval exactly as it excludes `pendingAskId`: a call held for the owner is not child silence. `delegation.maxAssignmentWallClockMs` keeps counting (it is the owner's budget). The widget's `ui/` code is not changed, so it shows the row as `blocked`.

**How the answer is consumed (R2).** `Injection` gains `answer`: a record that resolves a wait inside the child process and is never injected into the session. `core/delivery.ts` judges it against the active assignment and the pending approval id (stale otherwise; a `revoke` needs no pending id), and, unlike the prompt kinds, it is never held behind an earlier held record, so an answer is not stuck behind a queued prompt. `ChildRuntime` handles it in `#deliver`: it resolves the waiter, records the outcome and the optional grant in state, and acknowledges it in `lastAck`. A stale answer (answered, expired, withdrawn or unknown id) is refused in `lastAck` with the cause and marked processed.

| Event                                        | Child                                                                                                                                       | Owner                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Sent                                         | call held; `pendingApproval` set                                                                                                            | `approval` notice: tool, full arguments, id, deadline, how to answer                                                       |
| Answered                                     | approve runs the tool; deny returns "denied by owner agent <id>: <reason>", the reason last and after saying it is not user approval (#444) | `answer_tool_call` receipt says the record was written, not delivered                                                      |
| Timed out (`approval.waitMs`)                | denied: "no answer within <wait>; owner notified"                                                                                           | an owner message says the call was denied and why; `lastApproval` expired; no kill                                         |
| Interrupted, stopped or session aborted (R7) | `ctx.signal` aborts the hold; request withdrawn; `lastApproval` withdrawn                                                                   | a late answer is refused as stale with that cause                                                                          |
| Owner restarted                              | still held; deadline unchanged                                                                                                              | unprocessed requests are delivered again by the watcher; processed ones show in `list_agents` (`pendingApproval` in state) |
| Child process gone                           | held call is gone                                                                                                                           | `exited` handling clears the pending field; an answer is refused as not live                                               |

Steer, interrupt and stop still work on a held child (R7): the child's lifecycle stays `running`, so `services/messaging.ts`'s liveness checks accept them; an interrupt record makes the runtime abort the session, which fires `ctx.signal` and withdraws the hold, and the runtime also withdraws it directly in case the abort does not reach the handler.

The expiry notice is an `ownerMessage` record written by the child, not a notice computed by the owner's health scan, because the owner has no timer for it; it reaches the owner as an owner message that starts with "Attention".

## Owner surface

`answer_tool_call({ agent, approvalId?, decision, reason?, scope?, tool? })`: `decision` is `approve`, `deny` or `revoke`. `approve` and `deny` need `approvalId`; `scope` (`once` default, or `run`) applies to `approve` only; `reason` is optional text the child sees on a denial; `revoke` needs `tool` (a run-scoped grant to withdraw) and no `approvalId`. It refuses, with the cause and the action, a request that is not pending: unknown, already answered (by whom, with what), expired, withdrawn, or settled earlier; first settle wins (a second answer written in the same instant is refused by the child as stale). A new owner tool, not an extension of `reply_agent`: a decision is structured, and `reply_agent` answers a prose question and ends the child's wait for its turn. `list_agents` and the status rows show a pending child as `awaiting-approval`; `inspect_agent` shows the arguments in full and the active run-scoped grants.

## Scope of an approval

`once` (default) covers only this call. `run` covers further calls to the same tool until the assignment ends; it is recorded in `approvalGrants`, cleared when a new assignment starts, listed by `inspect_agent` and revocable. Argument patterns are deferred: TODO(#238).

## Who may approve

Approval-gated tools are only as strong as the child's other grants: a child with an ungated write tool or shell can write records into its own mailbox, and the child runtime does not authenticate the answer's sender, the same as for the existing kinds. An owner's answer is the owner agent's decision, never the user's approval (FM-04, R14). The direct owner may answer; every answer records `decidedBy` (the answering agent's id), and the text the child sees says "approved by owner agent <id>" or "denied by owner agent <id>", never a bare "approved". An owner that is itself a child and is unsure escalates with mechanisms it already has: it asks its own owner (`await_owner`) and answers once told; the child's wait is bounded meanwhile. A user answering directly through a `/pelegate` command is deferred: TODO(#237). A per-tool authority that forces escalation to the root session is deferred until requested. A child whose definition has an `agents` list can launch a grandchild from one of those definitions, and if that definition grants the gated tool outright, the grandchild runs it without approval. This is closed by default: a definition's `agents` list is empty unless set, so the child may launch no definitions (`allowedDefinitions` is empty), and pelegate never passes its own `PELEGATE_*` variables to a child, so a grandchild's grants come only from its own definition. Keep gated tools out of the grants of definitions named in `agents`. A grandchild whose definition gates the tool is different: the child may not approve that call alone (next section).

## Approving below what you may run (#403)

An agent's approval carries no more authority than the agent has. When an agent that has an owner of its own approves a held call to a tool it cannot run without asking, `answer_tool_call` first asks that owner, and writes its answer only once the owner approved. "Cannot run without asking" means the tool is in the agent's own gated list, or it does not have the tool at all: otherwise having no `bash` would give it more say than having `bash` behind approval. It recurses, each level judging by its own tools, up to the first agent that has the tool outright or to the top-level owner, which decides everything that reaches it. `deny` and `revoke` never pass up.

- **One mechanism.** The approver's wait is an ordinary hold in its own `ToolApprovals` (`passUp`), under its own assignment: the same record, state field, notices, interrupt handling and one-at-a-time rule as a call of its own. `MessagingServiceImpl` reaches it through the `OwnAuthority` port, which only the child root supplies; a top-level owner, a Claude Code one included, answers as before.
- **The owner sees whose call it is.** The request carries `onBehalfOf`: the label path below the asking agent (`leaf`, `m2/leaf`), and that agent's definition and directory, as the asking agent reports them. The notice and `inspect_agent` show it.
- **The deadline is the first caller's.** The wait ends at the held call's own `expiresAt` when that is sooner than `approval.waitMs`, so nobody is asked past the point where the call was denied anyway. All levels share the first wait. When the first caller is interrupted or dies earlier, the levels above are not told and wait on until then.
- **After the wait everything is checked again**: the agent is live, on the same request, and still holds that call.
- **No, no answer, or an interrupt** leaves the call held and writes nothing. The approver is told the cause and can deny the call with a reason; otherwise it expires by itself.
- **Run-scoped grants.** A run grant the approver holds lets it approve that tool for the agents below it without asking again, and run it itself if it has it; the notice says so. An approver whose owner approved one call cannot hand out more: `scope: run` is then written as `once`, and the receipt says so. When a grant is withdrawn, the agent passes the revoke to each of its live children before it marks the record done, and each does the same. If a child cannot be reached, or a mailbox in the scope cannot be read, the owner gets one attention message that agents below may still have their grant; the withdrawal is not retried unless that message cannot be written, because later records would wait behind it.

What this does not do:

- A child whose definition grants a tool outright (`tools`) runs it without asking anybody, though its owner needs approval for it. That is an explicit grant: a coordinator may launch a builder without having the builder's tools.
- The test reads pi's active set when the agent answers. A tool the agent can reach only from a codemode script is not in it (pi's default for MCP tools), so its approval passes up: one question too many, not one too few. If the set cannot be read, it passes up.
- Tools are compared by name, as for `"*"`.
- While an approver waits, it runs no other tool, so its other children's questions wait too, at most until the held call's deadline.
- A run grant given while the approver had the tool outright stays when the approver is later resumed with that tool gated. So does one an agent below holds when its approver crashed and is resumed: the new run has no grant of its own to withdraw. Stop the agent below to end it.
- The check runs in the approver's own process. An approver with an ungated shell or write tool can get round it, like the gate itself.

## Claude Code children (follow-up)

Claude Code children are launched with `--allowedTools mcp__pelegate__*` and inline `--settings` hooks (`SessionStart`, `Stop`); there is no PreToolUse hook today. The same records would work with a PreToolUse command hook that writes the request, waits on the mailbox and emits an allow or deny decision. The hook's `timeout` must exceed `approval.waitMs` and a failure must block, or a timeout fails open. Until then a Claude definition with `approvalTools` is refused at launch with the cause (silently ignoring it would run the tool ungated). Deferred: TODO(#236), at the Claude launch hook site in `core/claude-launch.ts`.

## Layers (R5)

`ports/approval.ts` holds the port types (`ToolApprovalGate`, the verdict), types only. The neutral logic (request, answer, expiry, scope, grants) is `services/child-approval.ts`, composed by `ChildRuntime`, which stays the single writer of `state.json`; the argument cap and the verdict texts live there too (core cannot import settings as a value). The pi `tool_call` adapter is `packages/pi-pelegate/src/adapters/pi-tool-approval.ts` (pi-adapters may import only ports, settings and kinds). Wiring, including the environment read, is `runtime/child-root.ts`. No new directory, so no layer-table entry.

## Relation to #94

#94 asks for a command policy for FreeHand children that allows or denies each bash command. This feature is the third answer such a policy needs, "ask the owner". They should share the definition fields (`tools` grants, `approvalTools` asks, a future pattern list denies or allows) and the refusal wording; FreeHand would map `approvalTools` onto its `pre_bash` hook. Neither blocks the other.

## Uncertainty ledger

| Rank | Unknown                                                      | State                                                                                                                                                                                 |
| ---- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Does a `tool_call` handler hold for minutes in a live child? | Retired: 35 s hold in a real pi loop; no pi or provider timeout in the path. Test: a real-time hold through pi's loop with a faux provider.                                           |
| 2    | Health alerts while held.                                    | Retired by rule and test: `inactivity()` excludes a pending approval; the wall-clock budget keeps counting by design.                                                                 |
| 3    | How the child receives the answer mid-turn.                  | Retired: the existing mailbox poll runs `#pass` while a turn is running; the `answer` injection resolves the waiter in `#deliver` and is not held behind a prompt-type record (test). |
| 4    | Sequential preflight delays sibling calls.                   | Accepted: approvals are human-speed already.                                                                                                                                          |
| 5    | `--tools` drops unlisted extension tools from the registry.  | Retired: gated names are added to `--tools` (launch-args tests, including MCP).                                                                                                       |

## Open measurements

- TBD: store-read cost against the parent commit (`npm run bench`, scenarios status-reload-burst and status-reload-records), expected no change because the state schema only gained three optional fields and no read path changed. A first run under machine load (about 70 on 10 cores) flagged fs.watch counters (watch, watchEvents) and derived stat and readdir counts at 1.1 to 3.1 times in those two scenarios, and repeats of one scenario varied from ok to 3.06, so the counters are not stable under load; rerun on a quiet machine, and if the watch counter still exceeds the parent, bisect to the schema change.
- TBD: a full `npm run validate` with no failures, expected to pass: under load, 5 to 22 tests that also fail on the parent (path length and temp-directory realpath on macOS, fs.watch timing) failed; none failed only on this branch.
