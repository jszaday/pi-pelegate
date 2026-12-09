# Installing pelegate

pelegate is a pi package: its `package.json` has a `pi` field naming the extension (`src/index.ts`) and the skill directory (`skills/`). pi loads the TypeScript directly, so there is no build step. The bundled agent definition (`src/definitions/agents`) is read from the package itself.

## Install from git

```sh
pi install git:github.com/jszaday/pi-pelegate
```

This clones the repository and adds it to `packages` in pi's global `settings.json`, so every pi session loads it. Pin a tag or commit with `@<ref>` (`git:github.com/jszaday/pi-pelegate@v0.1.0`); a pinned ref is not moved by updates. Add `-l` to install for one project (`.pi/settings.json`, read only after the project is trusted). `pi update --extensions` refreshes an unpinned install; `pi remove git:github.com/jszaday/pi-pelegate` removes it.

## Install from a local checkout (development)

```sh
git clone https://github.com/jszaday/pi-pelegate
cd pi-pelegate
npm ci
pi install "$PWD"
```

A local path is loaded in place, not copied, so edits apply at the next pi start or `/reload`. To try a checkout once without changing settings, run `pi -e <checkout>/src/index.ts`.

## Switch off pi-herdsman

pelegate replaces pi-herdsman, and both register delegation tools, so run only one. Remove herdsman (`pi remove npm:pi-herdsman`, or the source shown by `pi list`), or turn it off without removing it in `pi config` (Tab switches scope). Existing definitions in `<agentDir>/agents` keep working; see "Migrating from pi-herdsman" in the README for the other differences.

## What herdr-core needs

- `hc` 0.1.23 on `PATH`, with the core running (`hc server start`). pelegate does not start it; when the socket is missing it prints the command to run.
- Run pi inside an `hc` terminal. A session outside `hc` can still delegate, but its children have no parent terminal and peers are unavailable.

## Check that it is loaded

Start pi and run `/pelegate`: it lists the agents this session delegated to (empty at first). `/pelegate-settings` shows effective settings, and `/skill:pelegate-guide` should be offered. `pi list` shows the installed source.

To check without a model or a real config, point pi at a scratch directory and ask it for its commands over RPC:

```sh
export PI_CODING_AGENT_DIR=$(mktemp -d)
pi install "$PWD"
echo '{"type":"get_commands"}' | pi --mode rpc --no-session
```

The output lists `pelegate`, `pelegate-settings` and `skill:pelegate-guide`.
