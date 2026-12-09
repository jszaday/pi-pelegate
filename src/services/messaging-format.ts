// Formats child-to-owner records (ask, ownerMessage, result) as the notices the owner's pi session
// receives. Every notice goes through the shared sender envelope (amendment R14, FM-04), so the
// model sees who sent it and that it is not user approval. Results are capped (FM-41): the
// owner's context gets the head of the text and a pointer to the stored result, which
// `read_evidence` reads in pages.

import { renderMessageFile, summarizeAttachment } from "../core/message-prep.ts";
import { formatResultRef } from "../core/correlation.ts";
import type {
  AskRecord,
  Attachment,
  OwnerMessageRecord,
  ResultRecord,
  StoredRecord,
} from "../ports/records.ts";
import type { OwnerNotice } from "../ports/runtime.ts";
import { runningTasksNotice } from "./child-background.ts";
import { envelope } from "./shared/envelope.ts";

export interface FormatContext {
  /** The mailbox's agent label; used instead of the record's own label claim. */
  label: string;
  /** `mailbox.resultInjectMaxBytes`. */
  resultMaxBytes: number;
  /** A fresh uuid for the boundary of each embedded file. */
  newBoundary: () => string;
  /** Whether the request this result answers is in the mailbox (core correlation). */
  requestKnown: boolean;
  /** `delivery.wake` of the record's kind. */
  wake: boolean;
}

const UTF8_CONTINUATION_MASK = 0xc0; // pelegate-protocol: the top two bits of a UTF-8 byte
const UTF8_CONTINUATION = 0x80; // pelegate-protocol: bit pattern 10xxxxxx marks a continuation byte
const WARNING_SHARE_DIVISOR = 2; // pelegate-protocol: the warning and the result text split the budget evenly
const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** The longest prefix of `text` within `maxBytes` UTF-8 bytes that ends on a character edge. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  // A continuation byte (10xxxxxx) at the cut means the character starts earlier: drop all of it.
  while (end > 0 && (bytes[end]! & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function attachmentLines(attachments: readonly Attachment[] | undefined): string {
  if (!attachments || attachments.length === 0) return "";
  const lines = attachments.map((a) => `- ${summarizeAttachment(a)}`);
  return `\nAttachments (read each with read_evidence):\n${lines.join("\n")}`;
}

const OUTCOME_LINE: Record<ResultRecord["outcome"], string> = {
  completed: "finished its task",
  failed: "failed",
  interrupted: "was interrupted before it finished",
  exited:
    "ended without writing a result (its terminal exited); the text below is what pelegate knows",
};

function formatResult(stored: StoredRecord<"result">, ctx: FormatContext): OwnerNotice {
  const record: ResultRecord = stored.record;
  const ref = formatResultRef(ctx.label, stored.seq);
  const parts: string[] = [`Agent "${ctx.label}" ${OUTCOME_LINE[record.outcome]} (${ref}).`];
  if (!ctx.requestKnown) {
    parts.push(
      `Its request ${record.requestId} is not in the mailbox any more, so this result cannot be matched to a task.`,
    );
  }
  // The warning comes first so a long result cannot bury it; it is cut to half the budget so it
  // cannot bury the result either, and its bytes count against the budget.
  const warning = runningTasksNotice(record);
  let remaining = ctx.resultMaxBytes;
  if (warning.length > 0) {
    // A record written outside the store is not bounded at write time, so the warning is cut too.
    const warningText = warning.join("\n");
    const shownWarning = truncateUtf8(warningText, Math.floor(remaining / WARNING_SHARE_DIVISOR));
    parts.push(
      shownWarning.length < warningText.length
        ? `${shownWarning}\n[Warning truncated; read the rest with read_evidence on ref ${ref}.]`
        : shownWarning,
    );
    remaining = Math.max(0, remaining - bytesOf(shownWarning));
  }
  const text = record.text ?? "";
  if (text !== "") {
    const shown = truncateUtf8(text, remaining);
    remaining -= bytesOf(shown);
    parts.push(shown);
    if (shown.length < text.length) {
      parts.push(
        `[Truncated: ${bytesOf(text) - bytesOf(shown)} of ${bytesOf(text)} bytes not shown. Read the rest with read_evidence on ref ${ref}; do not redo the work.]`,
      );
    }
  }
  if (record.error) parts.push(`Error (${record.error.code}): ${record.error.message}`);
  if (record.outcome === "exited") {
    parts.push(
      `Check it with inspect_agent, or continue its session with resume_agent using ${ref}.`,
    );
  }
  const references: Attachment[] = [];
  for (const attachment of record.attachments ?? []) {
    if (attachment.type === "inline" && bytesOf(attachment.content) <= remaining) {
      remaining -= bytesOf(attachment.content);
      parts.push(
        renderMessageFile(
          { name: attachment.name, bytes: bytesOf(attachment.content) },
          { content: attachment.content, boundary: ctx.newBoundary() },
        ),
      );
    } else references.push(attachment);
  }
  const listed = attachmentLines(references);
  return notice("result", ctx, parts.join("\n") + listed, {
    recordId: record.id,
    requestId: record.requestId,
    seq: stored.seq,
    ref,
    outcome: record.outcome,
  });
}

function formatAsk(stored: StoredRecord<"ask">, ctx: FormatContext): OwnerNotice {
  const record: AskRecord = stored.record;
  const body =
    `Agent "${ctx.label}" asks a question and waits for the answer (ask ${record.id}):\n` +
    `${record.question}${attachmentLines(record.attachments)}\n` +
    `Answer it with reply_agent (agent "${ctx.label}").`;
  return notice("ask", ctx, body, {
    recordId: record.id,
    requestId: record.requestId,
    seq: stored.seq,
    askId: record.id,
  });
}

function formatOwnerMessage(stored: StoredRecord<"ownerMessage">, ctx: FormatContext): OwnerNotice {
  const record: OwnerMessageRecord = stored.record;
  const body = `Message from agent "${ctx.label}" (no reply needed):\n${record.text}${attachmentLines(record.attachments)}`;
  return notice("ownerMessage", ctx, body, {
    recordId: record.id,
    requestId: record.requestId,
    seq: stored.seq,
  });
}

function notice(
  kind: "result" | "ask" | "ownerMessage",
  ctx: FormatContext,
  body: string,
  details: Record<string, unknown>,
): OwnerNotice {
  return {
    kind,
    from: ctx.label,
    wake: ctx.wake,
    content: envelope({ from: { role: "child", label: ctx.label }, kind, body }),
    details: { label: ctx.label, ...details },
  };
}

export function formatOwnerRecord(
  stored: StoredRecord,
  ctx: FormatContext,
): OwnerNotice | undefined {
  switch (stored.record.kind) {
    case "result":
      return formatResult(stored as StoredRecord<"result">, ctx);
    case "ask":
      return formatAsk(stored as StoredRecord<"ask">, ctx);
    case "ownerMessage":
      return formatOwnerMessage(stored as StoredRecord<"ownerMessage">, ctx);
    default:
      return undefined;
  }
}
