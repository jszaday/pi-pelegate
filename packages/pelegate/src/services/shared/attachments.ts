// Turns a message and its `files` into the stored text plus attachments (design section 2.3,
// amendment K2). Core's prepareMessage renders and measures; this file does the I/O it leaves to
// services: result-ref lookup in the mailbox, and snapshots plus bounded reads through the
// EvidenceStore. Used by owner messages (messaging.ts) and delegate/resume request files
// (delegation.ts). A file whose content fits is embedded in the text; any other file is kept as an
// evidence snapshot the recipient reads with read_evidence. Nothing here touches a mailbox for
// writing, so a failure leaves nothing behind except unreferenced evidence, which retention collects.

import { utf8Bytes } from "../../core/fan-in.ts";
import {
  prepareMessage,
  type MessageFile,
  type MessageHeading,
  type PreparedAttachment,
} from "../../core/message-prep.ts";
import { parseResultRef, canonicalResultRef, type ResultRef } from "../../kinds/result-ref.ts";
import type { Attachment } from "../../ports/records.ts";
import type { IdGen, SelfIdentity } from "../../ports/runtime.ts";
import type { Outcome } from "../../ports/services.ts";
import type { EvidenceStore, MailboxStore } from "../../ports/store.ts";
import type { Settings } from "../../settings/schema.ts";
import { isAbortError } from "./abort.ts";
import { fail, ok } from "./outcome.ts";

export interface AttachmentDeps {
  store: Pick<MailboxStore, "locate" | "list" | "readState">;
  evidence: Pick<EvidenceStore, "snapshotFile" | "readPage">;
  ids: IdGen;
  settings: Pick<Settings, "mailbox">;
  identity: Pick<SelfIdentity, "scopeId" | "sessionId">;
}

/**
 * The two callers differ in three real ways; each is an option, not a second code path.
 */
export interface AttachmentOptions {
  /**
   * Which result refs may be attached. `session`: only an agent this session started (delegation
   * request files; others fail `invalid_request`). `scope`: any agent in the scope (owner messages;
   * an unknown ref fails `not_found`).
   */
  results: "session" | "scope";
  /**
   * How an embedded local file is stored. `inline`: as an `inline` attachment holding the content
   * (owner messages). `reference`: always as the `file` snapshot reference, even when the text also
   * embeds it (request files, so the request keeps the durable copy).
   */
  embedded: "inline" | "reference";
  /**
   * What an aborted signal does. `fail`: return an `aborted` failure (owner messages). `throw`:
   * rethrow the abort for the caller's own abort handling (delegation).
   */
  abort: "fail" | "throw";
}

export interface PreparedMessage {
  /** The record's `text`: the message with embedded files. */
  text: string;
  attachments: Attachment[];
  /** Non-fatal notes for the caller, such as a file listed twice. */
  warnings: string[];
}

/** One input entry after resolution: what core renders and what is stored if not embedded. */
interface Resolved {
  file: MessageFile;
  /** The attachment when the file is not embedded. */
  asReference: Attachment;
  /** The attachment when the file is embedded; absent for result refs (always a binding). */
  asInline?: Attachment;
}

const isAbsolute = (path: string): boolean => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/** Paths are resolved against `cwd`; the evidence store resolves symlinks itself. */
export function resolveFilePath(cwd: string, path: string): string {
  if (isAbsolute(path)) return path;
  return `${cwd.replace(/[\\/]+$/, "")}/${path}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Store and evidence errors say "over the <key> limit of <n>", "larger than <n> bytes" or "grew
 * beyond <n> bytes" when a size limit is the cause.
 */
export function isSizeLimitError(error: unknown): boolean {
  return /\bover the\b.*\blimit\b|\bexceeds?\b|\blarger than\b|\bgrew beyond\b/i.test(
    errorText(error),
  );
}

async function readWhole(
  evidence: AttachmentDeps["evidence"],
  id: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  let text = "";
  let byteOffset: number | undefined;
  for (;;) {
    const page = await evidence.readPage(
      id,
      byteOffset === undefined ? {} : { byteOffset },
      signal,
    );
    text += page.text;
    if (page.nextByteOffset === undefined) return text;
    // A page that does not advance would loop forever; stop with what was read.
    if (page.nextByteOffset === byteOffset) return text;
    byteOffset = page.nextByteOffset;
  }
}

function resolveResult(
  deps: AttachmentDeps,
  options: AttachmentOptions,
  ref: string,
  parsed: ResultRef,
): Outcome<Resolved> {
  const { scopeId, sessionId } = deps.identity;
  const mailbox = deps.store.locate(scopeId, parsed.label);
  let text: string | undefined;
  let seq: number | undefined;
  try {
    const owned =
      options.results === "scope" || deps.store.readState(mailbox)?.ownerSessionId === sessionId;
    const found = owned
      ? deps.store
          .list(mailbox, ["result"], { afterSeq: parsed.index - 1 })
          .find((stored) => stored.seq === parsed.index)
      : undefined;
    text = found?.record.text ?? (found ? "" : undefined);
    seq = found?.seq;
  } catch (error) {
    return fail(
      "io",
      `The result ${ref} could not be read: ${errorText(error)}`,
      "Check the mailbox of that agent with list_agents, or attach the text as a file instead.",
      { ref },
    );
  }
  if (text === undefined || seq === undefined) {
    return options.results === "scope"
      ? fail(
          "not_found",
          `No result matches ${ref}.`,
          "Pass a ref exactly as a delivered result or list_agents shows it, or send the text itself.",
          { ref },
        )
      : fail(
          "invalid_request",
          `${ref} is not a result of an agent this session started, or it has no text.`,
          "Pass an exact result ref from a result notice of this session, or a file path.",
          { ref },
        );
  }
  const size = utf8Bytes(text);
  return ok({
    file: {
      name: ref,
      bytes: size,
      ...(text.length > 0 && size <= deps.settings.mailbox.inlineAttachmentLimitBytes
        ? { content: text }
        : {}),
    },
    asReference: {
      type: "result",
      binding: {
        ref,
        canonicalRef: canonicalResultRef(scopeId, parsed.label, seq),
      },
    },
  });
}

async function resolveLocal(
  deps: AttachmentDeps,
  full: string,
  signal: AbortSignal | undefined,
  abort: AttachmentOptions["abort"],
): Promise<Outcome<Resolved>> {
  const aborted = (error?: unknown): Outcome<never> | undefined => {
    if (!(isAbortError(error) || signal?.aborted)) return undefined;
    if (abort === "throw")
      throw error ?? signal?.reason ?? new DOMException("Aborted", "AbortError");
    return fail("aborted", `Attaching ${full} was aborted.`, "Retry the call.");
  };
  let item;
  try {
    item = await deps.evidence.snapshotFile(full, signal);
  } catch (error) {
    const stopped = aborted(error);
    if (stopped) return stopped;
    return isSizeLimitError(error)
      ? fail(
          "too_large",
          `Cannot attach ${full}: ${errorText(error)}.`,
          "Attach a smaller file or a part of it, or ask the user to raise evidence.snapshotMaxBytes.",
          { file: full },
        )
      : fail(
          "invalid_request",
          `Cannot attach ${full}: ${errorText(error)}.`,
          "Pass the path of a readable UTF-8 text file, or remove it from files.",
          { file: full },
        );
  }
  const stopped = aborted();
  if (stopped) return stopped;
  const file: MessageFile = { name: full, bytes: item.bytes };
  const reference: Attachment = {
    type: "file",
    evidenceId: item.id,
    name: item.name,
    sha256: item.sha256,
    bytes: item.bytes,
  };
  let asInline: Attachment | undefined;
  if (item.bytes <= deps.settings.mailbox.inlineAttachmentLimitBytes) {
    try {
      const content = await readWhole(deps.evidence, item.id, signal);
      // A short or lossy read must not be embedded as if it were the file.
      if (utf8Bytes(content) === item.bytes) {
        file.content = content;
        asInline = {
          type: "inline",
          name: item.name,
          sha256: item.sha256,
          content,
        };
      }
    } catch (error) {
      const stopped = aborted(error);
      if (stopped) return stopped;
      // Not embeddable; the snapshot reference still works.
    }
  }
  return ok({
    file,
    asReference: reference,
    ...(asInline ? { asInline } : {}),
  });
}

/**
 * Renders `text` with `files` (local paths or `result:<label>#<n>` refs) for `heading`; `cwd`
 * resolves relative paths. Blank entries are skipped and repeats attached once (a repeated file
 * adds a warning). Fails with `too_large` (message over `mailbox.payloadLimitBytes`, or a file over
 * the snapshot limit), `not_found` or `invalid_request` for a bad result ref, `invalid_request`
 * for an empty message or an unreadable file, `io`, and `aborted` (see `options.abort`).
 */
export async function prepareAttachments(
  deps: AttachmentDeps,
  options: AttachmentOptions,
  heading: MessageHeading,
  text: string,
  files: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<Outcome<PreparedMessage>> {
  const resolved: Resolved[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const raw of files) {
    if (options.abort === "throw") signal?.throwIfAborted();
    const entry = raw.trim();
    if (entry === "") continue;
    const parsed = parseResultRef(entry);
    if (parsed) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      const one = resolveResult(deps, options, entry, parsed);
      if (!one.ok) return one;
      resolved.push(one.value);
      continue;
    }
    const full = resolveFilePath(cwd, entry);
    if (seen.has(full)) {
      warnings.push(`${entry} was listed twice and attached once.`);
      continue;
    }
    seen.add(full);
    const one = await resolveLocal(deps, full, signal, options.abort);
    if (!one.ok) return one;
    resolved.push(one.value);
  }
  const { mailbox } = deps.settings;
  const prepared = prepareMessage(
    heading,
    text,
    resolved.map((r) => r.file),
    {
      limitBytes: mailbox.payloadLimitBytes,
      inlineLimitBytes: mailbox.inlineAttachmentLimitBytes,
      boundary: deps.ids.uuid(),
    },
  );
  if (!prepared.ok) return prepared;
  const attachments = resolved.map((entry, index): Attachment => {
    const embedded: PreparedAttachment | undefined = prepared.value.attachments[index];
    if (options.embedded === "inline" && embedded?.inline && entry.asInline) return entry.asInline;
    return entry.asReference;
  });
  return ok({ text: prepared.value.text, attachments, warnings });
}
