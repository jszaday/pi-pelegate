// Turns an owner message and its `files` into the stored text plus attachments (design section
// 2.3, amendment K2). Core's prepareMessage renders and measures; this file does the I/O it leaves
// to services: result-ref lookup in the mailbox, and snapshots plus bounded reads through the
// EvidenceStore. A file whose content fits is embedded in the text and stored `inline`; any other
// file is kept as an evidence snapshot the recipient reads with read_evidence.

import { parseResultRef, type ResultRef } from "../core/correlation.ts";
import {
  prepareMessage,
  type MessageFile,
  type MessageHeading,
  type PreparedAttachment,
} from "../core/message-prep.ts";
import type { Attachment } from "../ports/records.ts";
import type { SelfIdentity, IdGen } from "../ports/runtime.ts";
import type { Outcome } from "../ports/services.ts";
import type { EvidenceStore, MailboxStore } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { isAbortError } from "./shared/abort.ts";
import { fail, ok } from "./shared/outcome.ts";

export interface AttachmentDeps {
  store: Pick<MailboxStore, "locate" | "list">;
  evidence: Pick<EvidenceStore, "snapshotFile" | "readPage">;
  ids: IdGen;
  settings: Pick<Settings, "mailbox">;
  identity: Pick<SelfIdentity, "scopeId" | "cwd">;
}

export interface BuiltMessage {
  /** The record's `text`: the message with embedded files. */
  text: string;
  attachments: Attachment[];
}

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** One input entry after resolution: what core renders and what is stored if not embedded. */
interface Resolved {
  file: MessageFile;
  /** The attachment when the file is not embedded. */
  asReference: Attachment;
  /** The attachment when the file is embedded; absent for result refs (always a binding). */
  asInline?: Attachment;
}

const isAbsolute = (path: string): boolean => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/** Paths are resolved against the owner's cwd; the evidence store resolves symlinks itself. */
export function resolveFilePath(cwd: string, path: string): string {
  if (isAbsolute(path)) return path;
  return `${cwd.replace(/[\\/]+$/, "")}/${path}`;
}

/** The scope-qualified ref stored in a ResultBinding (the store's canonicalResultRef format). */
const canonicalRef = (scopeId: string, label: string, seq: number): string =>
  `${scopeId}/${label}#${seq}`;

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

function resolveResult(deps: AttachmentDeps, ref: string, parsed: ResultRef): Outcome<Resolved> {
  const mailbox = deps.store.locate(deps.identity.scopeId, parsed.label);
  let found;
  try {
    found = deps.store
      .list(mailbox, ["result"], { afterSeq: parsed.index - 1 })
      .find((stored) => stored.seq === parsed.index);
  } catch (error) {
    return fail(
      "io",
      `The result ${ref} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      "Check the agent's mailbox files as described in the message, or retry without this result.",
      { ref },
    );
  }
  if (!found) {
    return fail(
      "not_found",
      `No result matches ${ref}.`,
      "Pass a ref exactly as a delivered result or list_agents shows it, or send the text itself.",
      { ref },
    );
  }
  const text = found.record.text ?? "";
  const size = bytesOf(text);
  const reference: Attachment = {
    type: "result",
    binding: { ref, canonicalRef: canonicalRef(deps.identity.scopeId, parsed.label, found.seq) },
  };
  const inline = deps.settings.mailbox.inlineAttachmentLimitBytes;
  return ok({
    file: {
      name: ref,
      bytes: size,
      ...(text.length > 0 && size <= inline ? { content: text } : {}),
    },
    asReference: reference,
  });
}

async function resolveLocal(
  deps: AttachmentDeps,
  path: string,
  signal: AbortSignal | undefined,
): Promise<Outcome<Resolved>> {
  const full = resolveFilePath(deps.identity.cwd, path);
  let item;
  try {
    item = await deps.evidence.snapshotFile(full, signal);
  } catch (error) {
    if (isAbortError(error) || signal?.aborted)
      return fail("aborted", `Attaching ${path} was aborted.`, "Retry the call.");
    const message = error instanceof Error ? error.message : String(error);
    const sizeLimit = /limit|too large|exceed/i.test(message);
    return fail(
      sizeLimit ? "too_large" : "invalid_request",
      `${path} could not be attached: ${message}`,
      sizeLimit
        ? "Send an excerpt, or ask the user to raise evidence.snapshotMaxBytes."
        : "Check the path exists and is a readable UTF-8 text file, or paste the content into the message.",
      { file: path },
    );
  }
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
      file.content = content;
      asInline = { type: "inline", name: item.name, sha256: item.sha256, content };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted)
        return fail("aborted", `Attaching ${path} was aborted.`, "Retry the call.");
      // Not embeddable; the snapshot reference still works.
    }
  }
  return ok({ file, asReference: reference, ...(asInline ? { asInline } : {}) });
}

/**
 * Renders `text` with `files` (local paths or `result:<label>#<n>` refs) for `heading`. Fails with
 * `too_large` over `mailbox.payloadLimitBytes`, `not_found` for an unknown result ref, and
 * `invalid_request` for an empty message or an unreadable file.
 */
export async function buildMessage(
  deps: AttachmentDeps,
  heading: MessageHeading,
  text: string,
  files: readonly string[],
  signal?: AbortSignal,
): Promise<Outcome<BuiltMessage>> {
  const resolved: Resolved[] = [];
  const seen = new Set<string>();
  for (const raw of files) {
    const entry = raw.trim();
    if (entry === "" || seen.has(entry)) continue;
    seen.add(entry);
    const parsed = parseResultRef(entry);
    const one = parsed
      ? resolveResult(deps, entry, parsed)
      : await resolveLocal(deps, entry, signal);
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
    if (embedded?.inline && entry.asInline) return entry.asInline;
    return entry.asReference;
  });
  return ok({ text: prepared.value.text, attachments });
}
