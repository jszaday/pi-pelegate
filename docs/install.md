# Installing pelegate

The pi extension is `@jszaday/pi-pelegate`; it depends on the `@jszaday/pelegate` runtime package at the same version, and npm installs both. The repository root is a private workspace root whose `pi` field names the extension (`packages/pi-pelegate/src/index.ts`) and the skill directory (`packages/pi-pelegate/skills`), so a git install of the repository loads the extension. pi loads the TypeScript directly and a git install needs no build: `@jszaday/pelegate`'s `exports` point at its source inside the workspace, and only the npm tarball is built (`docs/design.md`, section 2.1.1). The bundled agent definition is read from the `@jszaday/pelegate` package.

## Install from npm

```sh
pi install npm:@jszaday/pi-pelegate
```

pi installs the package and its `@jszaday/pelegate` dependency. This is the supported route.

## Install from git

```sh
pi install git:github.com/jszaday/pi-pelegate
```

This clones the repository and adds it to `packages` in pi's global `settings.json`, so every pi session loads it. Pin a tag or commit with `@<ref>` (`git:github.com/jszaday/pi-pelegate@v0.3.0`); a pinned ref is not moved by updates. Pin 0.3.0 or later: `v0.1.0` is the older single-package layout. Add `-l` to install for one project (`.pi/settings.json`, read only after the project is trusted). `pi update --extensions` refreshes an unpinned install; `pi remove git:github.com/jszaday/pi-pelegate` removes it.

## Upgrade

Upgrade every install that shares a data directory together.

For the pi extension installed from npm or from git without a pinned version or ref:

```sh
pi update --extensions
```

A pinned install does not move: install the new version or ref with `pi install`, for example `pi install npm:@jszaday/pi-pelegate@<version>`. Then run `/reload` or restart the sessions that are running.

For Claude Code owners and the `pelegate` command:

```sh
npm install --global @jszaday/pelegate@latest
```

Then start a new session. If you registered the hooks with `pelegate hook settings` instead of the plugin, run it again and replace your `hooks`.

By default a running child survives a restart of its owner (`delegation.childrenOutliveOwner`), and keeps part of the old version's behaviour, the code it loaded at start, until it is replaced. Let such children finish, or stop them and start new ones.

## Install from a local checkout (development)

```sh
git clone https://github.com/jszaday/pi-pelegate
cd pi-pelegate
npm ci
pi install "$PWD"
```

A local path is loaded in place, not copied, so edits apply at the next pi start or `/reload`. `npm ci` is required first: pi does not install dependencies for a local path, and `pi-pelegate` finds `@jszaday/pelegate` through the workspace link in `node_modules`. To try a checkout once without changing settings, run `pi -e <checkout>/packages/pi-pelegate/src/index.ts`.

## Install the CLI and the Claude Code plugin

The `pelegate` command-line client and the experimental Claude Code integration are in the `@jszaday/pelegate` package, which does not need pi:

```sh
npm install --global @jszaday/pelegate
pelegate --help
```

For Claude Code, load the plugin from the installed package: `claude --plugin-dir "$(npm root -g)/@jszaday/pelegate/claude-plugin"`. See `docs/claude-plugin.md`; the integration is experimental.

## Switch off pi-herdsman

pelegate replaces pi-herdsman, and both register delegation tools, so run only one. Remove herdsman (`pi remove npm:pi-herdsman`, or the source shown by `pi list`), or turn it off without removing it in `pi config` (Tab switches scope). Existing definitions in `<agentDir>/agents` keep working; see "Migrating from pi-herdsman" in `docs/usage.md` for the other differences.

## What herdr-core needs

- `hc` 0.1.23 on `PATH`, with the core running (`hc server start`). pelegate does not start it; when the socket is missing it prints the command to run.
- Run pi inside an `hc` terminal. A session outside `hc` can still delegate, but its children have no parent terminal and peers are unavailable.

## Shared home directories and containers

Give each machine or container its own data directory, and set `PELEGATE_DATA_DIR` where you start pi, claude or the `pelegate` command. This also works in a shell profile that the machines share:

```sh
export PELEGATE_DATA_DIR=~/.pelegate-data/$(hostname)
```

A machine or container that shares its host name with another (as with host networking), or whose host name changes, needs a fixed name of its own instead, set somewhere only it reads. A new directory starts empty, so set this before starting a session: agents, results and messages in the old directory are not moved and will not be seen.

The reason: pelegate judges whether a lock's holder is still running by its process id, which means nothing on another machine or in another container. A lock that is still held can then be granted again, two records can get the same number, and the later one can be skipped until its reader restarts ([#40](https://github.com/jszaday/pi-pelegate/issues/40)). The data directory defaults to `pelegate` under pi's agent directory, so sharing a home directory is enough to share it. A single machine whose home directory is on a network file system is not affected by this, although we have not specifically tested that setup.

## Check that it is loaded

Start pi and run `/pelegate`: it lists the agents this session delegated to (empty at first). `/pelegate-settings` shows effective settings, and `/skill:pelegate-guide` should be offered. `pi list` shows the installed source.

To check without a model or a real config, point pi at a scratch directory and ask it for its commands over RPC:

```sh
export PI_CODING_AGENT_DIR=$(mktemp -d)
pi install "$PWD"
echo '{"type":"get_commands"}' | pi --mode rpc --no-session
```

The output lists `pelegate`, `pelegate-settings` and `skill:pelegate-guide`.
