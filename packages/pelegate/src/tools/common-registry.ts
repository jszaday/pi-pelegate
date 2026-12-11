// Tools every agent gets at every depth: the owner root, a delegating child and a leaf child at
// `delegation.maxAgentDepth` all register these. A tool every agent needs goes here, not in TOOLS
// (owner tools; a leaf has none of them) or CHILD_TOOLS (child-only).

import type { ToolDef } from "../ports/tool.ts";
import { whoami } from "./whoami.ts";

export const COMMON_TOOLS: readonly ToolDef[] = [whoami];
