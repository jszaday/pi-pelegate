// The extension factory (design section 2.1). Picks the root: the child root when the PELEGATE_*
// contract is in the environment, the owner root otherwise, and fills the production defaults.
// The factory only registers pi event handlers; everything else starts in `session_start`
// (amendment F4). The double-load guard lives in the roots, keyed per pi runtime.

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHcClient } from "@jszaday/pelegate/backend/hc-client";
import { BUNDLED_AGENTS_DIR } from "@jszaday/pelegate/definitions/bundled";
import { hasChildContract, readProcessEnv } from "@jszaday/pelegate/adapters/env-reader";
import { createNodeLaunchHost, nodeEndpointFs, nodeIds } from "@jszaday/pelegate/adapters/host";
import { createNodeClock } from "@jszaday/pelegate/adapters/node-clock";
import { piAgentDir } from "./adapters/pi-settings.ts";
import { installChildRoot } from "./runtime/child-root.ts";
import { installOwnerRoot, type PiRootHost, type RootDeps } from "./runtime/owner-root.ts";

const require = createRequire(import.meta.url);

/** The protocol version peers compare is pelegate's own; the packages ship in lockstep. */
function pelegateVersion(): string {
  return (require("@jszaday/pelegate/package.json") as { version: string }).version;
}

/** Production dependencies for both roots. */
export function productionDeps(): RootDeps {
  const env = readProcessEnv();
  const clock = createNodeClock();
  return {
    env,
    clock,
    ids: nodeIds,
    pelegateVersion: pelegateVersion(),
    extensionPath: fileURLToPath(new URL("./index.ts", import.meta.url)),
    claudeMainPath: require.resolve("@jszaday/pelegate/cli/main"),
    bundledAgentsDir: BUNDLED_AGENTS_DIR,
    uid: process.getuid?.() ?? 0,
    platform: process.platform,
    agentDir: piAgentDir,
    endpointFs: nodeEndpointFs,
    hcClient: ({ endpoint, settings, logger, trace }) =>
      createHcClient({
        endpoint,
        env,
        clock,
        settings: settings.hc,
        logger,
        ...(trace ? { trace } : {}),
      }),
    host: createNodeLaunchHost(env),
    argv: [...process.argv],
  };
}

/** Installs the root this process needs. Exposed with injectable deps for tests. */
export function install(pi: PiRootHost, deps: RootDeps): "owner" | "child" {
  if (hasChildContract(deps.env)) {
    installChildRoot(pi, deps);
    return "child";
  }
  installOwnerRoot(pi, deps);
  return "owner";
}

export default function pelegate(pi: ExtensionAPI): void {
  install(pi, productionDeps());
}
