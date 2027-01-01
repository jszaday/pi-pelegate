// Formats child-to-owner records (ask, ownerMessage, result) as the notices the owner's pi session
// receives. Every notice goes through the shared sender envelope (amendment R14, FM-04), so the
// model sees who sent it and that it is not user approval. Results are capped (FM-41): the
// owner's context gets the head of the text and a pointer to the stored result, which
// `read_evidence` reads in pages.

import { resumeAdvice } from "../kinds/resume-advice.ts";
import { formatTokens } from "../kinds/tokens.ts";
import { renderMessageFile, summarizeAttachment } from "../core/message-prep.ts";
import { formatResultRef } from "../core/correlation.ts";
import type {
  ApprovalRequestRecord,
  AskRecord,
  Attachment,
  OwnerMessageRecord,
  ResultRecord,
  StoredRecord,
} from "../ports/records.ts";
import type { OwnerNotice, ContextUsage } from "../ports/runtime.ts";
import { runningAgentsNotice, runningTasksNotice } from "./child-background.ts";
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
  /** `delegation.closeOnResultHoldMs` when close on result is on, else 0 (absent: 0). */
  closeHoldMs?: number;
  /** The agent ran on Claude Code (absent: pi). */
  claude?: boolean;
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

/** The active context size a pi result reported on settle: what a resume would pay to re-read. */
function contextUsageLine(usage: ContextUsage): string {
  const window = formatTokens(usage.contextWindow);
  const tokens =
    usage.tokens === null
      ? `${window}-token window`
      : `${formatTokens(usage.tokens)} of ${window} tokens`;
  const percent = usage.percent === null ? "" : ` (${Math.round(usage.percent)}% used)`;
  return `Context after the run: ${tokens}${percent}.`;
}

/**
 * The warning blocks of a result, sharing one budget. With both, the running-agents notice gets half
 * of it, or more when the whole tasks warning leaves more free; the tasks warning gets the rest.
 */
function warningTexts(record: ResultRecord, ctx: FormatContext): string[] {
  const budget = Math.floor(ctx.resultMaxBytes / WARNING_SHARE_DIVISOR);
  const holdMs = ctx.closeHoldMs ?? 0;
  const allTasks = runningTasksNotice(record, undefined, holdMs).join("\n");
  const agents = runningAgentsNotice(
    record,
    allTasks
      ? Math.max(
          Math.floor(budget / WARNING_SHARE_DIVISOR),
          budget - bytesOf(allTasks) - bytesOf("\n"),
        )
      : budget,
  ).join("\n");
  const tasks = runningTasksNotice(
    record,
    agents ? budget - bytesOf(agents) - bytesOf("\n") : budget,
    holdMs,
  ).join("\n");
  return [tasks, agents].filter((text) => text !== "");
}

function formatResult(stored: StoredRecord<"result">, ctx: FormatContext): OwnerNotice {
  const record: ResultRecord = stored.record;
  const ref = formatResultRef(ctx.label, stored.seq);
  const parts: string[] = [`Agent "${ctx.label}" ${OUTCOME_LINE[record.outcome]} (${ref}).`];
  if (!ctx.requestKnown) {
    parts.push(
      `Its request ${record.requestId} is not in the mailbox any more, so this result cannot be matched to a task.`,
    );
  }
  // One line of session state, like the header: short and fixed, so it is not counted in the
  // result-size budget below (the warnings and the result text are).
  if (record.contextUsage !== undefined) parts.push(contextUsageLine(record.contextUsage));
  // The warnings come first so a long result cannot bury them; together they get at most half the
  // budget so they cannot bury the result either (their list lines are dropped to fit; a record
  // written outside the store is not bounded at write time), and their bytes count against it.
  let remaining = ctx.resultMaxBytes;
  for (const warning of warningTexts(record, ctx)) {
    parts.push(warning);
    remaining = Math.max(0, remaining - bytesOf(warning));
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
      resumeAdvice(
        ctx.claude === true,
        `Check it with inspect_agent, or continue its session with resume_agent using ${ref}.`,
      ),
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

function formatApproval(stored: StoredRecord<"approvalRequest">, ctx: FormatContext): OwnerNotice {
  const record: ApprovalRequestRecord = stored.record;
  const below = record.onBehalfOf;
  const body =
    (below
      ? `Agent "${ctx.label}" passes up a call it may not approve alone (approval ${record.id}): agent "${below.agent}" below it wants to run ${record.toolName}. As "${ctx.label}" reports it, that agent's definition is ${below.definition} and its directory ${below.cwd}. Arguments, in full:\n`
      : `Agent "${ctx.label}" holds a call to ${record.toolName} and waits for your decision (approval ${record.id}). Arguments, in full:\n`) +
    `${JSON.stringify(record.args)}\n` +
    `It denies the call itself if you do not answer by ${new Date(record.expiresAt).toISOString()}. ` +
    `Decide it with answer_tool_call (agent "${ctx.label}", approvalId ${record.id}): approve, or deny with a reason. ` +
    (below
      ? `Scope once covers this call. Scope run lets "${ctx.label}" decide ${record.toolName} for the agents below it, and run it itself if it has the tool, until its assignment ends. `
      : "") +
    `Your answer is your decision as an agent; the user has not approved this call. Read the arguments before approving.`;
  return notice("approval", ctx, body, {
    recordId: record.id,
    requestId: record.requestId,
    seq: stored.seq,
    approvalId: record.id,
    tool: record.toolName,
    ...(below ? { onBehalfOf: below } : {}),
    expiresAt: record.expiresAt,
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
  kind: "result" | "ask" | "approval" | "ownerMessage",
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
    case "approvalRequest":
      return formatApproval(stored as StoredRecord<"approvalRequest">, ctx);
    case "ownerMessage":
      return formatOwnerMessage(stored as StoredRecord<"ownerMessage">, ctx);
    default:
      return undefined;
  }
}
