// Turns a task and its `files` into the request text and attachments (amendment K2: services
// resolve files, core renders). Files are snapshotted into the evidence store, so the request holds
// a durable copy; a file small enough is also embedded in the text. A `result:<label>#<n>` ref of
// one of this owner's agents is attached as a result binding. Nothing here touches a mailbox, so a
// failure leaves nothing behind except unreferenced evidence, which retention collects.

import { parseResultRef } from "../kinds/result-ref.ts";
import { prepareMessage, type MessageFile } from "../core/message-prep.ts";
import { utf8Bytes } from "../core/fan-in.ts";
import type { Attachment } from "../ports/records.ts";
import type { IdGen, SelfIdentity } from "../ports/runtime.ts";
import type { Outcome } from "../ports/services.ts";
import type { EvidenceStore, MailboxStore } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { isAbortError } from "./shared/abort.ts";
import { fail, ok } from "./shared/outcome.ts";

export interface TaskFilesDeps {
  evidence: EvidenceStore;
  store: Pick<MailboxStore, "locate" | "list" | "readState">;
  ids: IdGen;
  settings: Pick<Settings, "mailbox">;
  identity: Pick<SelfIdentity, "scopeId" | "sessionId">;
}

export interface PreparedTask {
  text: string;
  attachments: Attachment[];
  warnings: string[];
}

const isAbsolute = (path: string): boolean => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Store and evidence errors say "over the <key> limit of <n>" when a size limit is the cause. */
export function isSizeLimitError(error: unknown): boolean {
  return /\bover the\b.*\blimit\b|\bexceeds?\b/i.test(errorText(error));
}

/**
 * Prepares `text` and `files` as a `Task` message. `cwd` resolves relative paths. Fails with
 * `invalid_request` (empty text, unreadable or missing file, unknown ref), `too_large` (message or
 * file over a limit) or `aborted`.
 */
export async function prepareTask(
  deps: TaskFilesDeps,
  text: string,
  files: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<Outcome<PreparedTask>> {
  const inlineLimit = deps.settings.mailbox.inlineAttachmentLimitBytes;
  const messageFiles: MessageFile[] = [];
  const attachments: Attachment[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const ref of files) {
    signal?.throwIfAborted();
    const result = parseResultRef(ref);
    if (result) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      const mailbox = deps.store.locate(deps.identity.scopeId, result.label);
      let owned = false;
      let body: string | undefined;
      try {
        owned = deps.store.readState(mailbox)?.ownerSessionId === deps.identity.sessionId;
        body = owned
          ? deps.store
              .list(mailbox, ["result"], { afterSeq: result.index - 1 })
              .find((stored) => stored.seq === result.index)?.record.text
          : undefined;
      } catch (error) {
        return fail(
          "io",
          `Cannot read ${ref}: ${errorText(error)}.`,
          "Check the mailbox of that agent with list_agents, or attach the text as a file instead.",
          { ref },
        );
      }
      if (body === undefined) {
        return fail(
          "invalid_request",
          `${ref} is not a result of an agent this session started, or it has no text.`,
          "Pass an exact result ref from a result notice of this session, or a file path.",
          { ref },
        );
      }
      const bytes = utf8Bytes(body);
      messageFiles.push({
        name: ref,
        bytes,
        ...(bytes <= inlineLimit ? { content: body } : {}),
      });
      attachments.push({
        type: "result",
        binding: {
          ref,
          // The scope-qualified form the store's result lookup uses.
          canonicalRef: `${deps.identity.scopeId}/${result.label}#${result.index}`,
        },
      });
      continue;
    }
    const absolute = isAbsolute(ref) ? ref : `${cwd.replace(/\/+$/, "")}/${ref}`;
    if (seen.has(absolute)) {
      warnings.push(`${ref} was listed twice and attached once.`);
      continue;
    }
    seen.add(absolute);
    try {
      const item = await deps.evidence.snapshotFile(absolute, signal);
      signal?.throwIfAborted();
      let content: string | undefined;
      if (item.bytes <= inlineLimit) {
        const page = await deps.evidence.readPage(item.id, {}, signal);
        if (
          !page.truncated &&
          page.nextByteOffset === undefined &&
          utf8Bytes(page.text) === item.bytes
        )
          content = page.text;
      }
      messageFiles.push({
        name: absolute,
        bytes: item.bytes,
        ...(content === undefined ? {} : { content }),
      });
      attachments.push({
        type: "file",
        evidenceId: item.id,
        name: item.name,
        sha256: item.sha256,
        bytes: item.bytes,
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      return isSizeLimitError(error)
        ? fail(
            "too_large",
            `Cannot attach ${absolute}: ${errorText(error)}.`,
            "Attach a smaller file or a part of it, or ask the user to raise evidence.snapshotMaxBytes.",
            { file: absolute },
          )
        : fail(
            "invalid_request",
            `Cannot attach ${absolute}: ${errorText(error)}.`,
            "Pass the path of a readable UTF-8 text file, or remove it from files.",
            { file: absolute },
          );
    }
  }
  const prepared = prepareMessage("Task", text, messageFiles, {
    limitBytes: deps.settings.mailbox.payloadLimitBytes,
    inlineLimitBytes: inlineLimit,
    boundary: deps.ids.uuid(),
  });
  if (!prepared.ok) return prepared;
  return ok({ text: prepared.value.text, attachments, warnings });
}
