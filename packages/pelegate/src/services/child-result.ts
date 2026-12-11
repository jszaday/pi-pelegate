// Turns what pi reported on settle into the fields of a `result` record (design section 3 step 7).
//
// Decisions:
// - The final assistant text is the whole result (FM-12): text over `mailbox.resultInlineMaxBytes`
//   (never above `mailbox.payloadLimitBytes`) is cut, and the full text is stored as evidence and
//   attached, so nothing is lost and the record stays deliverable.
// - A settle with no tool call at all still yields a result (FM-31): the outcome depends only on
//   what pi reported, never on whether the child called a child tool.
// - Handoff attachments (`attach_handoff`) ride only on a completed result.

import type { Attachment, ResultBinding, ResultOutcome, ResultRecord } from "../ports/records.ts";
import type { Logger, SettledInfo } from "../ports/runtime.ts";
import type { EvidenceStore } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { boundText, cutToBytes, sanitizeErrorText } from "./child-text.ts";

export interface ResultDraft {
  outcome: ResultOutcome;
  text?: string;
  error?: ResultRecord["error"];
  attachments: Attachment[];
}

export interface BuildResultInput {
  info: SettledInfo;
  label: string;
  requestId: string;
  evidence: Pick<EvidenceStore, "putText">;
  logger: Logger;
  settings: Settings;
  handoff: readonly ResultBinding[];
  /** A tighter cap than the settings' result caps, for text that is wrapped before it is sent. */
  maxBytes?: number;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The outcome pi's settle implies, before any size handling. */
export function classifySettle(
  info: SettledInfo,
  errorMaxBytes: number,
): Omit<ResultDraft, "attachments"> {
  if (info.aborted)
    return {
      outcome: "interrupted",
      error: {
        code: "aborted",
        message: "The agent's run was cancelled before it finished, and was not continued.",
      },
    };
  if (info.error !== undefined) {
    const cause = sanitizeErrorText(info.error);
    return {
      outcome: "failed",
      error: {
        code: "execution_error",
        message: boundText(
          cause ? `Agent model execution failed: ${cause}` : "Agent model execution failed",
          errorMaxBytes,
        ),
      },
    };
  }
  const text = info.finalText?.trim() ?? "";
  // TODO(#36): P3. Herdsman named a rejected await_owner attachment in
  // the empty-result message; here an empty result gives only the generic cause.
  // TODO(#28): P3 (FM-71). Definitions have no handoff-requirement field, so a
  // completed result is never marked handoffMissing. Current behavior: delivered as is.
  if (!text)
    return {
      outcome: "failed",
      error: { code: "empty_result", message: "The agent finished without any assistant text." },
    };
  return { outcome: "completed", text };
}

export async function buildResult(input: BuildResultInput): Promise<ResultDraft> {
  const { settings } = input;
  const base = classifySettle(input.info, settings.mailbox.errorTextMaxBytes);
  const attachments: Attachment[] = [];
  if (base.outcome !== "completed" || base.text === undefined) return { ...base, attachments };

  const cap = Math.min(
    settings.mailbox.resultInlineMaxBytes,
    settings.mailbox.payloadLimitBytes,
    input.maxBytes ?? Number.POSITIVE_INFINITY,
  );
  let text = base.text;
  if (cutToBytes(text, cap).truncated) {
    const full = text;
    let notice: string;
    try {
      const item = await input.evidence.putText(
        `result-${input.label}-${input.requestId}.txt`,
        full,
      );
      attachments.push({
        type: "file",
        evidenceId: item.id,
        name: item.name,
        sha256: item.sha256,
        bytes: item.bytes,
      });
      notice = `\n\n[Result cut at ${cap} bytes: the full ${item.bytes}-byte text is stored as evidence ${item.id}; read the rest with read_evidence.]`;
    } catch (error) {
      input.logger.warn("child-runtime: the full result text could not be stored as evidence", {
        error: errorMessage(error),
      });
      notice = `\n\n[Result cut at ${cap} bytes: the full text could not be stored (${boundText(errorMessage(error), settings.mailbox.errorTextMaxBytes)}), so the rest is lost.]`;
    }
    const room = Math.max(0, cap - new TextEncoder().encode(notice).length);
    text = `${cutToBytes(full, room).text}${notice}`;
  }
  for (const binding of input.handoff) attachments.push({ type: "result", binding });
  return { outcome: "completed", text, attachments };
}

/** A completed record the store refused as too large becomes a failed one that says why. */
export function failedTooLarge(
  record: ResultRecord,
  cause: string,
  settings: Settings,
): ResultRecord {
  const { text: _text, attachments: _attachments, ...rest } = record;
  return {
    ...rest,
    outcome: "failed",
    error: {
      code: "result_too_large",
      message: boundText(
        `The agent's result exceeded the mailbox record limit and was not delivered: ${cause}`,
        settings.mailbox.errorTextMaxBytes,
      ),
    },
  };
}
