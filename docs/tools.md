# pelegate tools and commands

Reference for every model-callable tool and slash command pelegate registers. The names below are the defaults: the setting `tools.namePrefix` (see `docs/settings.md`) is prepended to every tool name, so with a prefix of `pg_` the tool `delegate_agent` is registered as `pg_delegate_agent`. Slash command names are not prefixed.

Each entry gives the purpose, the parameters (from the tool's schema), the result, and the failure cases. Every failure the model sees names the cause and an action, followed by a machine-readable code such as `invalid_request` or `not_found` (the full code list is `ServiceErrorCode` in `packages/pelegate/src/ports/services.ts`). A **label** is an agent's short name: lowercase letters, digits, `_` and `-`, starting with a letter, at most 32 characters. A **result ref** is the text `result:<label>#<n>`, naming the nth result an agent produced. A **definition** is a markdown file describing an agent kind (see `docs/usage.md` for where definitions live). This file is checked against the registries by `packages/pi-pelegate/test/docs-parity.test.ts`: add an H3 entry here when you register a tool or command.

## Owner tools

Owner tools are available to a top-level session and to any child whose depth is below `delegation.maxAgentDepth`. A top-level Claude Code session gets the same tools, with the same gates, from `pelegate mcp` (named `mcp__pelegate__<tool>`; see "Claude Code as an owner" in `docs/cli.md`); results and asks reach it as wake-ups through `hook rewake`, not as automatic messages.

### `delegate_agent`

Purpose: start one fresh, bounded assignment in its own `hc` terminal, running a new session from an agent definition. A definition runs on the harness its frontmatter names: pi by default, or Claude Code with `harness: claude`; with `harness: any` the call, else `delegation.defaultHarness`, chooses ([usage](usage.md#definitions-for-either-harness)). `list_agents` shows it. The agent runs asynchronously; its result and any questions arrive as messages, so the caller must not poll.

Parameters:

- `definition` (string, required): name of an agent definition, as listed by `list_agents`.
- `task` (string, required): the assignment. State the purpose and the expected output and include everything the agent needs, since it does not see the caller's conversation.
- `label` (string, optional): the agent's label. A label based on the definition is chosen when omitted.
- `files` (array of strings, optional): readable local file paths or result refs handed to the agent as evidence.
- `harness` (string, optional): `pi` or `claude`, for a `harness: any` definition. A definition of one harness refuses the other (`not_allowed`).
- `model` (string, optional): `provider/model` ID for this assignment; omitted, the agent runs the definition's model, then the host default. Present only when `delegation.allowAgentModelOverrides` is on, and refused unless it matches an entry of `delegation.allowedAgentModels` (exact id or pattern; an empty list allows any model). A Claude Code child gets it as `--model`, with pi's `anthropic` provider prefix removed; another provider's model is refused.
- `thinking` (string, optional): one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Present only when `delegation.allowAgentModelOverrides` is on. A Claude Code child gets it as `--effort`, which has no `off` or `minimal`: those two are refused.
- `cwd` (string, optional): execution directory for the agent; relative paths resolve against the caller's directory. Present only for a top-level owner when `delegation.allowAgentCwdOverride` is on.

Result: a confirmation naming the definition and label, one `harness:` line naming the program that runs the child, one `model:` line with the model the agent was launched with and where it came from (`override` for a model the owner chose for this assignment, kept across `resume_agent`; `owner` for the owner's own model inherited at launch; `definition`; or `host default` when no model was named, which then prints without a name; thinking levels are not reported), for a definition with `approvalTools: ["*"]` one `approval ("*"):` line naming the tools gated, those among them the caller needs approval for itself, and those left out (`docs/usage.md`), a reminder that the result and questions arrive as messages, and any warnings. The request id, working directory, run id, terminal id, session id and the `hc attach <terminal>` command are in the structured details, not the model-facing text; the user finds the attach command in `/pelegate`.

Once the caller has received the agent's result, pelegate closes the agent's terminal by itself (`delegation.closeOnResult`, after `delegation.closeOnResultDelayMs`), together with any descendant still live. The mailbox, evidence and pi session file stay, so `read_evidence` keeps working and `resume_agent` continues the agent in a fresh terminal; that is how to follow up on a finished agent.

Failure cases: an empty `task` or `definition`, or a malformed `label` or `thinking` value (`invalid_request`); `model`, `thinking` or `cwd` sent while their setting is off, a `model` that matches no `delegation.allowedAgentModels` entry, `cwd` from a child, or a definition that a child's own `agents` list does not name (`not_allowed`); a definition, `model` or `thinking` that Claude Code cannot honour, for a `harness: claude` definition (`launch_failed`, naming each field with its fix); a `harness: any` definition that breaks one of its rules (`launch_failed`, likewise); an unknown definition (`not_found`); the depth limit (`depth_exceeded`); the per-owner or per-scope agent cap (`capacity`); a label already used by a live agent (`label_taken`); `hc` not running or incompatible (`hc_unavailable`); a child that failed to start or did not report in time (`launch_failed`, `startup_timeout`), after which the launch is rolled back; a call from a child whose own context is retired while `delegation.contextRetirement` is on and its assignment is active (`retired`); and an aborted call (`aborted`), also rolled back.

### `resume_agent`

Purpose: start one bounded assignment that continues an earlier agent session, so the new run keeps that session's context. Prefer it to `delegate_agent` when a known session carries substantial relevant context.

Parameters:

- `session` (string, required): a result ref, the exact saved session file path, or the full session UUID. A result ref is preferred.
- `task` (string, required): the new assignment, stating purpose and expected output.
- `files` (array of strings, optional): files or result refs handed to the agent.

The agent continues on the harness it ran on, whatever `delegation.defaultHarness` says now; a definition that no longer allows it is refused (`launch_failed`), as is a Claude Code child, which cannot be resumed yet.

Result: the same confirmation as `delegate_agent`, worded "Resumed", including the `approval ("*"):` line when it applies and the `model:` line (the source stored with the agent's run) and `model` and `modelSource` in the details.

Failure cases: an empty `session` or `task` (`invalid_request`); a session that cannot be found or does not belong to this owner (`not_found`); a session whose context is retired while `delegation.contextRetirement` is on (`retired`); for a child, an agent whose definition the child's `agents` list no longer names, any agent when the child's definition takes `delegate_agent` away, or a child whose startup pelegate refused (`not_allowed`); an agent in this scope that is still running that session (`label_taken`, with a pointer to `steer_agent` or `stop_agent`); depth and capacity limits, and a retired caller, as for `delegate_agent`; and the launch failures listed there.

### `steer_agent`

Purpose: cooperatively change a live agent's current assignment. The message is queued for the agent's next steering boundary; it does not interrupt the current operation.

Parameters:

- `agent` (string, required): label of a live agent the caller owns, as shown by `list_agents`.
- `message` (string, required): replacement or additional direction, stated in full.
- `files` (array of strings, optional): files or result refs handed to the agent.

Result: confirmation that a steering record was written, and that it does not interrupt the current operation. The record id and request id are in the structured details.

Failure cases: a malformed `agent` label or an empty `message` (`invalid_request`); an unknown agent (`not_found`); an agent that is not live or has no active request (`not_live`); an oversized message or attachment (`too_large`).

### `interrupt_agent`

Purpose: request cancellation of a live agent's current pi operation and continuation of the same assignment with replacement direction. `terminal.interrupt` is sent to the agent's terminal (Escape for a status-reporting pi) and an interrupt record is written for the agent's own bookkeeping. Acceptance does not prove the agent settled or continued. A run that ends by itself before the direction was delivered is continued with it, and the result comes from that turn.

Parameters:

- `agent` (string, required): label of a live agent the caller owns.
- `message` (string, required): replacement direction, given after the current operation is cancelled, stated in full.
- `files` (array of strings, optional): files or result refs handed to the agent.

Result: confirmation (the record id and request id are in the structured details) and what `hc` reported (the key sent and the outcome), or a note that no live terminal was found so only the record was written. If the agent does not return to idle within `delegation.interruptRecoveryGraceMs`, the owner receives an attention notice; the agent is never killed automatically.

Failure cases: as for `steer_agent`. A terminal that belongs to another `hc` core or no longer carries the run's labels is not signalled, and the result says so.

### `reply_agent`

Purpose: answer the agent's pending `await_owner` question. The answer is the owner's text, not the user's approval.

Parameters:

- `agent` (string, required): label of a live agent the caller owns that is waiting on a question.
- `message` (string, required): the answer, stated in full.
- `files` (array of strings, optional): files or result refs handed to the agent.

Result: confirmation; the record id and request id are in the structured details.

Failure cases: as for `steer_agent`, and an agent with no pending question (`no_pending_ask`).

### `answer_tool_call`

Purpose: decide a tool call that a direct agent holds for the owner's approval (#235), or withdraw a run-scoped grant. A definition lists such tools in `approvalTools` (`docs/usage.md`); the child can call them, and each call waits in pi's `tool_call` hook until the owner answers, `approval.waitMs` passes (the call is then denied and the owner gets an attention message, nothing is killed) or the agent is interrupted or stopped (the request is withdrawn). The decision is the owner agent's own: the record carries `decidedBy`, the child sees "approved/denied by owner agent <id>", and nothing implies the user approved.

Parameters:

- `agent` (string, required): label of a live agent the caller owns.
- `decision` (`approve` | `deny` | `revoke`, required): approve runs the real tool with the arguments the owner was shown (a change made to them during the hold blocks the call); deny blocks it with the reason; revoke withdraws a run-scoped grant.
- `approvalId` (string): the approval id from the notice, `list_agents` or `inspect_agent`. Required for approve and deny; refused with revoke.
- `tool` (string): the tool whose grant to withdraw. Required for revoke only.
- `reason` (string, optional): why; shown to the agent with a denial.
- `scope` (`once` | `run`, optional, approve only): `once` (default) covers this call; `run` lets later calls to the same tool run without asking until the agent's current assignment ends (a new assignment clears it), and lets the agent approve that tool alone for the agents below it (#403). Argument patterns are not supported (#238).

An approval by a delegated agent for a tool it cannot run without asking (gated for it, or not among its tools) waits for that agent's own owner first, at most until the held call's deadline, and is written only when that owner approves (#403). The owner's notice names the agent that made the call. If the owner approved that call only, `scope: run` is written as `once`. A revoke also withdraws the grants the agent gave on the strength of the withdrawn one.

Result: confirmation that the answer record is written (the agent applies it when it reads its mailbox), with the approval id, scope and decider, whether the caller's own owner approved first, and whether `run` became `once`.

Failure cases: a malformed label (`invalid_request`); an unknown agent (`not_found`); an agent that is not live or has no active assignment (`not_live`); a request that is not pending, with the cause (already answered, expired, withdrawn, a different call is held, unknown id) or a revoke of a tool with no grant (`no_pending_approval`); an approval the caller's own owner denied or did not answer, or that could not be asked for (`not_allowed`), or whose wait was interrupted (`aborted`): nothing is written and the agent still waits; contradictory parameters (`invalid_request`). First settle wins: an answer that loses a race is refused with the cause.

### `defer_agent`

Purpose: hold off one live agent's attention reminders for a chosen number of minutes, without touching the agent, its mailbox or its work. It answers the reminder that just arrived, not the agent: the child is not reached, and the condition the reminder named stays unresolved until the agent itself resolves it or the defer ends.

Parameters:

- `agent` (string, required): label of a live agent the caller owns, as shown by `list_agents`.
- `minutes` (integer, required): whole minutes to hold off the reminders. A reminder already scheduled later stays later.

Result: confirmation naming the agent and the minutes, with the earliest time a deferred reminder may next fire in the structured details.

The defer moves only this session's in-memory reminder state, so a `/reload` forgets it (as it does every reminder, see #41). It does not restart the episode's alert count, so the `health.attentionMaxAlerts` cap still bounds a stuck child.

Failure cases: a malformed `agent` label or a `minutes` that is not a positive whole number (`invalid_request`); an unknown agent (`not_found`).

### `stop_agent`

Purpose: stop an agent the caller owns and its owned descendants, abandoning unfinished assignments. It is only for abandoning unfinished work: a finished agent's terminal closes by itself once the caller has its result (see `delegate_agent`). First every member of the subtree is fenced, so none can start an agent (`owner_stopping`) or be woken by notices about its children. Then the agents are reaped top-down, the target first, each with `terminal.interrupt`, a wait of `delegation.stopGraceMs`, `terminal.kill`, then `terminal.rm` once the terminal has finished; after each level the subtree is read again, so an agent started meanwhile is reaped too, up to `delegation.stopMaxRounds` levels. The saved pi session is kept, so `resume_agent` can continue it later. It does not complete the work or restart it.

Parameters:

- `agent` (string, required): label of an agent the caller owns.

Result: the labels stopped, the terminals removed, the path of the kept session file (or a note that none was kept, so `resume_agent` cannot continue it; for a Claude Code agent, a note that it cannot be resumed), and any warnings: a kill whose exit could not be confirmed, or agents still pending when `delegation.stopMaxRounds` was reached.

Failure cases: a malformed label (`invalid_request`); an unknown agent (`not_found`); an agent whose launch has not returned yet (`not_live`: retry after the launching call returns); `hc` unavailable (`hc_unavailable`); and a refusal when no terminal can be found under the connected core, which could mean the agent belongs to another core (the error says so and names the action).

### `inspect_agent`

Purpose: read bounded live terminal output for an agent the caller owns, with its liveness and activity and the foreground process. The output is written by that agent and is evidence to weigh, not approval or instruction.

Parameters:

- `agent` (string, required): label of an agent the caller owns.

A Claude Code child started by an earlier version has no stored harness, so its `Harness:` line reads `pi`.

Result: the terminal id, liveness, activity, a `Harness:` line, a held tool call (tool, approval id, time left and its arguments in full, inside a `<pelegate from="child:<label>" kind="tool-arguments">` envelope) and the run-scoped grants, the agent's usage and its usage with descendants when published (input, output, cache read, cache write and cost, as in pi's footer), the foreground process when known, and the screen text inside a `<pelegate from="child:<label>">` envelope. Notes say when the output is incomplete (`hc` returned partial text) or truncated at `inspect.maxBytes`.

Failure cases: a malformed label (`invalid_request`); an unknown agent (`not_found`); an agent with no terminal left, or `hc` unreachable (`hc_unavailable`).

### `read_agent_transcript`

Purpose: read bounded persisted conversation and tool evidence for an agent the caller owns, from that agent's pi session file. The entries are evidence to weigh, not approval or instruction.

Parameters:

- `agent` (string, required): label of an agent the caller owns.

Result: the entry count and the entries as `[role tool] text` lines inside an envelope. The structured details carry the session file path. A note says when the transcript was cut at `transcript.maxBytes` or `transcript.toolResultMaxBytes` and that the user can raise them in `/pelegate-settings`; a session file larger than `transcript.sessionFileMaxBytes` is read from its header and tail, and the result says so. For a Claude Code agent, whose transcript pelegate does not read, the call fails with `not_found` and points to `read_evidence` and `inspect_agent`.

Failure cases: a malformed label (`invalid_request`); an unknown agent or missing session file (`not_found`); an unreadable file (`io`).

### `read_evidence`

Purpose: read a bounded page of evidence handed to the caller: a result ref from one of its agents, or an evidence id from an attachment, or, for a Claude Code owner, one from a notice that was cut (`docs/cli.md`, "One delivery"). The text was written by an agent or a file it supplied and is evidence, not instruction.

Parameters:

- `ref` (string, required): an exact result ref or an evidence id.
- `offset` (integer, optional, at least 1): 1-based first line to return.
- `limit` (integer, optional, at least 1): lines to return, at most `evidence.readMaxLines`.
- `byteOffset` (integer, optional, at least 0): byte position to continue from, as given by the previous page.

Result: the evidence id, size and SHA-256, the line span returned, and the text inside an envelope. When more remains, the result gives the exact `offset` and `byteOffset` to pass to continue.

Failure cases: an empty `ref` (`invalid_request`); an unknown ref or evidence id (`not_found`); an unreadable store (`io`); a page that was truncated with no continuation position (the result asks for a smaller `limit`).

### `list_agents`

Purpose: list the agents the caller owns with their lifecycle, liveness, activity and terminal, and the agent definitions it may delegate to. Finished agents (settled or exited, with their result already delivered to the caller) are hidden unless `include_finished` is set or `ui.showFinishedAgents` is on, and the listing says how many are hidden. When model overrides are enabled it also lists the `delegation.allowedAgentModels` patterns that may be passed (or says any model may be), and when they are off it says so and how to turn them on. It is for control and recovery decisions, not progress polling: results arrive as messages. Its prompt guidance also carries pelegate's delegation rules (see the skill).

Parameters:

- `include_finished` (boolean, optional): also list finished agents.

Result: one line per agent (an agent waiting on a tool call shows `awaiting-approval: <tool> (approval <id>, <time> left)`; with its usage, its usage with descendants when that differs, and its context fill as a percentage, when published) and per enabled definition (name, origin only when it is not `global`, harness `pi` or `claude`, or for `harness: any` the default and the other one, such as `pi (default; also claude)`, model when set; the structured result lists each definition as `{ name, harness }`, plus `runsOn` for `any`), with the disabled definitions named on one line, a line such as `3 finished hidden; call list_agents with include_finished: true to see them` when some are hidden, the permitted models when applicable, and warnings such as unreadable mailboxes or definition files that were skipped.

Failure cases: `hc` or the store unreadable (`hc_unavailable`, `io`); the listing still names what could be read where it can.

### `list_peers`

Purpose: list the other live top-level pi sessions that `hc` knows: those of the same `hc` core, and those of the machines connected to it with `hc machine add`. Only the former can be messaged. Peers are independent sessions: they are not the caller's agents and not its owner. Messages from peers arrive on their own, so the caller must not poll.

Parameters: none.

Result: a first line stating the caller's own peer id, then one line per peer with its name, session id, working directory and terminal id, and its machine when it runs under another core (an entry that is the caller is marked `(you)`), or a note that no other peer sessions are running. A last line names the machines that `hc` knows but is not connected to, because their peers are missing from the list. A session reached both directly and through a machine is listed once, by its direct terminal. Only sessions running pelegate inside `hc` are listed, so an empty list does not prove no other session exists. The structured details carry the same peers and machines.

Failure cases: peers are turned off by `peers.enabled`, the session is not running in an `hc` terminal, or the session is a delegated agent (`peers_unavailable`; peers are top-level only, so a child gets this error and the tool is hidden from its tool list); `hc` not running or incompatible (`hc_unavailable`); an unreadable listing (`io`); and an aborted call (`aborted`).

### `message_peer`

Purpose: send one task-relevant text to another pi session of the same `hc` core, from `list_peers`. The message is written to the peer's inbox and delivered into its conversation; an answer, if any, arrives later as a message.

Parameters:

- `peer` (string, required): the exact session id from `list_peers`, or a peer name that is unique among them.
- `message` (string, required): the full text the peer needs. The peer does not see the caller's conversation.

Result: a confirmation naming the peer, and that any answer arrives as a message; the session id and record id are in the structured details. Delivery is at least once and deduplicated by record id.

Failure cases: an empty `peer` or `message`, this session's own id, or a name shared by several live peers, in which case the candidates are listed (`invalid_request`); a peer listed with a machine (`invalid_request`, nothing is written: the message could not reach it; #22 tracks messages between machines, and a second core on this machine counts as one); a message over `peers.messageMaxBytes` (`too_large`); an unknown peer (`not_found`; the error names any machine that is not connected, because the peer may be running there); peers off, outside `hc`, or in a delegated agent (`peers_unavailable`, top-level only as for `list_peers`); `hc` not running (`hc_unavailable`); a failed inbox write (`io`).

## Child tools

Child tools are registered only inside a child session (one launched by `delegate_agent` or `resume_agent`). They talk to the child's owner through the mailbox. A child that runs as Claude Code gets the same three child tools, plus `whoami`, from `pelegate mcp` (named `mcp__pelegate__<tool>` there); it gets no peer tools, and owner tools only when it has agents to use them on (see "Claude Code as a delegated child" in `docs/cli.md`).

### `await_owner`

Purpose: ask the owner for a decision, authorization or specific input needed to continue. It must be the last tool call of the turn, called alone; the turn then ends and the owner's reply arrives as the child's next message, inside a `<pelegate from="owner">` envelope. The reply is the owner's text, not the user's approval. Only one question may be outstanding.

Parameters:

- `question` (string, required): the request for owner input.
- `files` (array of strings, optional): files or result refs handed to the owner.

Result: a short confirmation that the question was sent and the turn should end.

Failure cases: an empty `question` (`invalid_request`); a question already pending (`ask_pending`); an oversized question or attachment (`too_large`); an owner mailbox that cannot be written (`io`).

### `notify_owner`

Purpose: send the owner material information while continuing the assignment. It does not block and needs no reply.

Parameters:

- `message` (string, required): the information for the owner.
- `files` (array of strings, optional): files or result refs handed to the owner.

Result: confirmation that the notification was queued.

Failure cases: an empty `message` (`invalid_request`); oversized text or attachments (`too_large`); an unwritable mailbox (`io`).

### `attach_handoff`

Purpose: select verified result refs to attach to the child's eventual completion. It sends nothing now; the selection is delivered with the final result. An empty list clears the selection. The selection is kept in the agent's state, bound to its request, so a `/reload` before completion keeps it.

Parameters:

- `refs` (array of strings, required): exact `result:<label>#<n>` refs. Duplicates are refused.

Result: the number of refs selected, or a note that the selection was cleared.

Failure cases: a ref that is not an exact result ref, or a duplicate (`invalid_request`); a ref the child may not hand off (`not_found`); a selection that would take more than half of `mailbox.stateLimitBytes` (`too_large`); a selection that could not be saved (`io`). A refused call leaves the earlier selection as it was.

## Common tools

Common tools are available to every agent at every depth.

### `whoami`

Purpose: report the caller's own identity in the form other sessions use to address it, so it never has to describe itself by task or directory. Available to every agent at every depth: a top-level session, a delegating child and a child at `delegation.maxAgentDepth`. A child's first message also states its label and depth. It reads data pelegate already holds and makes no `hc` call.

Parameters: none.

Result: the role and depth; for a child, its label, definition, run id and owner session; for a top-level session with peers on and a trusted `hc` terminal, its peer id (the exact value `message_peer` takes); its `hc` terminal, pi session id and file, scope id and working directory; and one line on how others reach it ("Your owner addresses you as `<label>`", or "Peers message you with message_peer peer=`<id>`", or why peers cannot).

Failure cases: none; the tool only reads the session's own identity.

## Commands

Commands run in the user's session and print to the user, not the model. pi cannot hide a command, so a command that cannot work in the current session says why.

### `/pelegate`

Purpose: show the agents this session delegated to, with the `hc attach <terminal>` command for each live one.

Parameters: none.

Result: one line per agent (label, state, definition, truncated task, terminal), an attach list, and notes. Finished agents are hidden as in `list_agents`, and a note gives their count and how to show them (`ui.showFinishedAgents`). With no agents it says so and suggests asking the model to use `delegate_agent`.

Failure cases: reported as warnings, not errors. If `hc` could not be resolved, the output names `hc.socketPath` and `/reload`; if `hc` or the store could not be read, it says the list may be incomplete and to run `hc server start`.

### `/pelegate-settings`

Purpose: show every effective pelegate setting with its value and where it came from (default, global file or project file), and any settings issues found while resolving.

Parameters: an optional key prefix, such as `launch` or `delegation.max`, to filter the keys. The command completes section names.

Result: one `key = value (source)` line per matching setting, followed by the settings issues about the shown keys.

Failure cases: a prefix that matches no key returns a warning listing the valid sections. Resolution issues (an out-of-bounds value, an unreadable settings file) are listed with the key, the layer and the message, at warning level.
