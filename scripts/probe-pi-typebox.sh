#!/bin/bash
# Manual probe (needs the `pi` binary, no model call): under pi, does pelegate import the same
# `typebox` instance as an extension in the same install tree? pi maps `typebox` for extensions, and
# a physical copy installed next to pelegate bypasses that mapping and creates a second instance
# (docs/design.md, section 2.1.1). Exits 0 when there is one instance.
#
#   scripts/probe-pi-typebox.sh <install-dir>
#
# <install-dir> is either a directory holding `node_modules/@jszaday/pelegate` and
# `node_modules/@jszaday/pi-pelegate` (an npm install of the tarballs), or a checkout / git clone
# with workspaces linked (`node_modules/@jszaday/pelegate` -> packages/pelegate). The probe adds a throwaway
# module to pelegate and a throwaway pi package inside the tree, loads it with a temp
# PI_CODING_AGENT_DIR, and removes both afterwards.
set -euo pipefail
tree=$(cd "${1:?usage: probe-pi-typebox.sh <install-dir>}" && pwd -P)
pel=$(cd "$tree/node_modules/@jszaday/pelegate" && pwd -P)
agent=$(mktemp -d)
probe="$tree/.pelegate-typebox-probe"
if [ -d "$pel/dist" ]; then module="$pel/dist/definitions/__probe.js"; else module="$pel/src/definitions/__probe.ts"; fi
cleanup() { rm -rf "$agent" "$probe" "$module"; }
trap cleanup EXIT
printf 'export * as tb from "typebox";\n' > "$module"
mkdir -p "$probe"
printf '{"name":"probe-ext","version":"0.0.0","type":"module","pi":{"extensions":["./index.ts"]}}\n' > "$probe/package.json"
cat > "$probe/index.ts" <<TS
import * as extension from "typebox";
import { writeFileSync } from "node:fs";
export default async function () {
  const seen: any = await import("@jszaday/pelegate/definitions/__probe");
  // The namespace objects differ by loader interop; \`Type\` is the instance's own object.
  writeFileSync("$agent/result.json", JSON.stringify({ sameInstance: extension.Type === seen.tb.Type }));
}
TS
# Never inherit a delegated child's contract or a real hc endpoint.
# grep exits 1 when nothing matches (a clean shell), which pipefail would turn into a failed assignment.
unset_args=$( (compgen -e | grep -E '^(PELEGATE_|HC_)' || true) | sed 's/^/-u /' | tr '\n' ' ')
# shellcheck disable=SC2086
env $unset_args PI_CODING_AGENT_DIR="$agent" pi install "$probe" > /dev/null
# shellcheck disable=SC2086
(printf '{"id":"1","type":"get_commands"}\n'; sleep 7) | env $unset_args PI_CODING_AGENT_DIR="$agent" timeout 40 pi --mode rpc --offline > /dev/null 2>&1 || true
if [ ! -f "$agent/result.json" ]; then echo "probe: the extension did not run; check that pi loads packages from $tree" >&2; exit 2; fi
cat "$agent/result.json"; echo
grep -q '"sameInstance":true' "$agent/result.json"
