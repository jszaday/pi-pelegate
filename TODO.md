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
