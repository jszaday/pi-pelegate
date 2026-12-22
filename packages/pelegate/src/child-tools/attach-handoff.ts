// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: attach_handoff ported onto ChildRuntimeService; refs are checked in execute (no schema pattern), an empty list clears the selection.

import { Type } from "typebox";
import { LABEL_PATTERN } from "../kinds/patterns.ts";
import type { HandoffSelection } from "../ports/services.ts";
import type { ChildToolContext, ToolDef, ToolResult } from "../ports/tool.ts";
import { fromOutcome, invalidParameter } from "../presentation/format.ts";

const LABEL_RE = new RegExp(LABEL_PATTERN);
const REF_PREFIX = "result:";

/** Exact `result:<label>#<n>`: the agent label rule, then a 1-based index with no leading zero. */
function isResultRef(ref: string): boolean {
  if (!ref.startsWith(REF_PREFIX)) return false;
  const hash = ref.lastIndexOf("#");
  if (hash === -1) return false;
  const label = ref.slice(REF_PREFIX.length, hash);
  const index = ref.slice(hash + 1);
  return (
    LABEL_RE.test(label) && /^[1-9][0-9]*$/.test(index) && Number(index) <= Number.MAX_SAFE_INTEGER
  );
}

const parameters = Type.Object(
  {
    refs: Type.Array(
      Type.String({
        minLength: 1,
        description: "Exact result reference, such as result:scout#21.",
      }),
      {
        description:
          "Result references to select for the eventual completion; an empty list clears the selection.",
      },
    ),
  },
  { additionalProperties: false },
);

export const attachHandoff: ToolDef<typeof parameters, ChildToolContext> = {
  name: "attach_handoff",
  label: "Attach handoff evidence",
  description:
    "Select verified result references for your eventual completion to your owner. This is non-blocking and does not send evidence now. Use only exact result:<label>#<n> references; text-only mentions do not grant access. An empty list clears the selection.",
  promptSnippet: "Select reusable results for this assignment's final handoff",
  parameters,
  executionMode: "sequential",
  async execute(params, ctx, signal) {
    const bad = params.refs.find((ref) => !isResultRef(ref));
    if (bad !== undefined)
      return invalidParameter("refs", bad, "exact result references such as result:scout#21");
    const seen = new Set<string>();
    for (const ref of params.refs) {
      if (seen.has(ref)) return invalidParameter("refs", ref, "each result reference at most once");
      seen.add(ref);
    }
    return fromOutcome(
      await ctx.child.attachHandoff({ refs: params.refs }, signal),
      formatSelection,
    );
  },
};

function formatSelection(selection: HandoffSelection): ToolResult {
  const count = selection.selected.length;
  return {
    text:
      count > 0
        ? `Selected ${count} result reference${count === 1 ? "" : "s"} for your eventual completion. This does not send evidence now.`
        : "Cleared the selected result references for your eventual completion.",
    details: { requestId: selection.requestId, selected: selection.selected },
  };
}
