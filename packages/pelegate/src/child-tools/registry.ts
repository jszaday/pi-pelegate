// Child-only tools (await_owner, notify_owner, attach_handoff), registered by the child root.
// The lead adds every line at integration (amendment A6).

import type { TSchema } from "typebox";
import type { ChildToolContext, ToolDef } from "../ports/tool.ts";
import { attachHandoff } from "./attach-handoff.ts";
import { awaitOwner } from "./await-owner.ts";
import { notifyOwner } from "./notify-owner.ts";

export const CHILD_TOOLS: readonly ToolDef<TSchema, ChildToolContext>[] = [
  awaitOwner,
  notifyOwner,
  attachHandoff,
];
