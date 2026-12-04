// The extension factory (design section 2.1). Picks the root: the child root when the PELEGATE_*
// contract is in the environment, the owner root otherwise, and fills the production defaults.
// The factory only registers pi event handlers; everything else starts in `session_start`
// (amendment F4). The double-load guard lives in the roots, keyed per pi runtime.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHcClient } from "./backend/hc-client.ts";
import { hasChildContract, readProcessEnv } from "./adapters/env-reader.ts";
import { createNodeLaunchHost, nodeEndpointFs, nodeIds } from "./adapters/host.ts";
import { createNodeClock } from "./adapters/node-clock.ts";
import { piAgentDir } from "./adapters/pi-settings.ts";
import { installChildRoot } from "./runtime/child-root.ts";
import { installOwnerRoot, type PiRootHost, type RootDeps } from "./runtime/owner-root.ts";

function packageVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return (JSON.parse(raw) as { version: string }).version;
}

/** Production dependencies for both roots. */
export function productionDeps(): RootDeps {
  const env = readProcessEnv();
  const clock = createNodeClock();
  return {
    env,
    clock,
    ids: nodeIds,
    pelegateVersion: packageVersion(),
    extensionPath: fileURLToPath(new URL("./index.ts", import.meta.url)),
    bundledAgentsDir: fileURLToPath(new URL("./definitions/agents", import.meta.url)),
    uid: process.getuid?.() ?? 0,
    agentDir: piAgentDir,
    endpointFs: nodeEndpointFs,
    hcClient: ({ endpoint, settings, logger }) =>
      createHcClient({ endpoint, env, clock, settings: settings.hc, logger }),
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
