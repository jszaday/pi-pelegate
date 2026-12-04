// Child-only tools (await_owner, notify_owner, attach_handoff), registered by the child root.
// The lead adds every line at integration (amendment A6).

import type { TSchema } from "typebox";
import type { ChildToolContext, ToolDef } from "../ports/tool.ts";

export const CHILD_TOOLS: readonly ToolDef<TSchema, ChildToolContext>[] = [];
