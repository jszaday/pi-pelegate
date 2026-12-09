# pelegate CLI

`pelegate` is a command-line client for the peer messaging runtime: it finds the other live pi sessions in the same herdr-core (`hc`), messages them, and waits for a reply. It builds the same `PeerServiceImpl`, `FileMailboxStore` and `hc` client the extension uses, with a stdout notifier in place of pi's, and never imports pi. Run it from a terminal inside `hc`; outside `hc` every peer command fails with `peers_unavailable`.

Run it as `node src/cli/main.ts <command>` from a checkout, or `npm link` the package and run `pelegate <command>`. It is TypeScript run directly by node (22.19 or later), with no build step. Node does not strip types under `node_modules`, so it works from a checkout or a link, not from a copy installed into `node_modules`.

## Commands

- `whoami`: this session's peer id, name, terminal, working directory, agent directory and `hc` socket. Needs no `hc` connection.
- `peers`: the other live peer sessions.
- `message <peer> <text...>`: send a message to a peer, given by session id or unique name. The words after the peer are joined with single spaces.
- `watch [--timeout-ms N]`: label this terminal as a peer, print the first message delivered to it in its sender envelope, remove the label and exit. The default timeout is 30 minutes. Any further message stays in the inbox for the next `watch`.

Output is JSON by default (the service outcome, `{ "ok": true, "value": ... }` or `{ "ok": false, "error": ... }`, on stdout). `--text` selects human text: results on stdout, errors on stderr as cause, `Action:` line and code. Put `--text` first, or right after `message`. For `watch`, JSON mode prints `{ kind, from, content, details }` and text mode prints the envelope text alone. Status lines (`watching as ...`) go to stderr.

Exit codes: 0 success, 2 service failure, 3 `watch` timed out, 64 usage or configuration error.

## Identity and data

- Session id (the peer id others address): `PELEGATE_CLI_SESSION_ID`, else `CLAUDE_CODE_SESSION_ID`, else an error. There is deliberately no process-id fallback: it would give each run a new id and leave an inbox behind.
- Name: `PELEGATE_CLI_NAME`, else `claude-<terminalId>` when the id came from `CLAUDE_CODE_SESSION_ID`, else `cli-<terminalId>` (`-nohc` outside `hc`).
- Data root: `<agent dir>/pelegate/`, where the agent dir is `PI_CODING_AGENT_DIR`, else `~/.pi/agent`, the same place pi sessions use, so the two see each other. A host-neutral root is deferred (`TODO(cli-data-root)` in `TODO.md`).
- Settings: the `pelegate` key of `<agent dir>/settings.json`, as for the extension. A project `.pi/settings.json` is not applied. `peers.enabled` must be true.
- `PELEGATE_CLI_DEBUG=1` prints the runtime's debug and info logs to stderr.

## Layout

`src/cli/main.ts` is the composition root and the only file that reads `process.env` or constructs concrete classes (layer `cli-root`). `args.ts` (parsing), `config.ts` (agent dir, session id, name), `format.ts` (output), `notifier.ts` (the one-message notifier) and `run.ts` (command orchestration over the `PeerService` port) are pure modules in layer `cli`, which may import only `ports/` and `settings/`; the rules are in `scripts/layers.config.ts`.
