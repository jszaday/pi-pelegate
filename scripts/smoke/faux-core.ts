// The faux model provider shared by the smoke extensions: replies come from a pure script
// function, so no smoke needs credentials. Approach from the T0.4 spike (amendment S7).

import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SMOKE } from "./config.ts";
import type { Block, ScriptMessage } from "./script.ts";

export type Decide = (depth: number, runId: string, messages: ScriptMessage[]) => Block[];

export function registerFaux(pi: ExtensionAPI, decide: Decide): void {
  // Depth and run id come from pelegate's launch contract; the root has neither.
  const depth = Number.parseInt(process.env.PELEGATE_DEPTH ?? "0", 10) || 0;
  const runId = process.env.PELEGATE_RUN_ID ?? "root";
  const faux = fauxProvider({
    provider: SMOKE.provider,
    api: `${SMOKE.provider}-api`,
    models: [{ id: SMOKE.model, input: ["text"] }],
  });
  const step = (context: { messages: unknown[] }) => {
    // Keep one step queued at all times: the faux queue errors when it runs dry.
    faux.appendResponses([step]);
    const blocks = decide(depth, runId, context.messages as ScriptMessage[]).map((block) =>
      block.type === "text" ? fauxText(block.text) : fauxToolCall(block.name, block.arguments),
    );
    return fauxAssistantMessage(blocks, {
      stopReason: blocks.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
    });
  };
  faux.setResponses([step]);
  pi.registerProvider(faux.provider);
}
