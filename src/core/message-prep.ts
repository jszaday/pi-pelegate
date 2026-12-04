// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: prepareMessageInput and its rendering split from file reading; callers read and hash files and pass sizes and text in. Supervisor and required-evidence parts removed.
//
// Pure message preparation: renders a message and its file attachments as one text, embedding
// each file's content while it fits and falling back to a reference when it does not.

import type { Attachment } from "../ports/records.ts";
import type { Outcome, ServiceError } from "../ports/services.ts";
import { utf8Bytes } from "./fan-in.ts";

export const FILE_HANDOFF_GUIDANCE =
  "Pass user-supplied or already-available artifacts relevant to the " +
  "recipient's assignment, decisions, integration, validation, or onward " +
  "handoff through `files`. Forward changed versions explicitly. For " +
  "dependent work, include relevant completed-agent result refs in the " +
  "recipient's `files` even when `task` or `message` summarizes their " +
  "findings. Do not assume the recipient inherits the sender's conversation " +
  "or arbitrary attachments. Preserve exact supplied result refs when " +
  "forwarding them and omit unrelated evidence. `files` carries evidence, " +
  "not runtime capability.";

export type MessageHeading = "Task" | "Steer" | "Reply" | "Question" | "Message" | "Interrupt";

/** A file the caller already resolved. Reading, hashing and path resolution stay with the caller. */
export interface MessageFile {
  /** Shown to the recipient: the canonical path, or the `result:<label>#<n>` ref. */
  name: string;
  bytes: number;
  /** Optional human label, shown as `label="..."`. */
  label?: string;
  /**
   * The decoded UTF-8 text, when the caller read it and it is not binary. Leave undefined for
   * binary, unreadable or too-large files; they are sent as references. Pass content only for
   * files within `inlineLimitBytes`; a larger one is never embedded either way.
   */
  content?: string;
}

export interface PrepareOptions {
  /** Largest message, as measured by `measure`. */
  limitBytes: number;
  /** Largest single embedded file. */
  inlineLimitBytes: number;
  /** Size of a candidate message as it will be stored (default: UTF-8 bytes of the text). */
  measure?: (text: string) => number;
  /** Fail instead of sending a reference when a file cannot be embedded. */
  requireInline?: boolean;
  fileOrder?: "filesFirst" | "textFirst";
  /** Unique marker for the file at an index; enables `transportText`. See `makeMarker`. */
  markerFor?: (index: number) => string;
}

export interface PreparedAttachment {
  name: string;
  inline: boolean;
  text?: string;
  marker?: string;
}

export interface PreparedMessage {
  text: string;
  /** Like `text`, with each embedded file's content replaced by its marker. */
  transportText?: string;
  attachments: PreparedAttachment[];
}

/** A control marker that stands for one attachment's bytes in transport text. */
export function makeMarker(uuid: string): string {
  return `pelegate-attachment-${uuid}`;
}

const HEX = 16; // pelegate-protocol: radix of the &#x..; character reference

/** Escapes control characters and XML metacharacters so a name cannot forge message structure. */
export function escapeMessageName(name: string): string {
  return [...name]
    .map((character) => {
      // \p{Cc} is exactly the C0 controls, DEL and the C1 controls.
      if (/\p{Cc}/u.test(character)) return `&#x${character.charCodeAt(0).toString(HEX)};`;
      if (character === "&") return "&amp;";
      if (character === '"') return "&quot;";
      if (character === "<") return "&lt;";
      if (character === ">") return "&gt;";
      return character;
    })
    .join("");
}

export function renderMessageFile(file: MessageFile, content?: string): string {
  const name = escapeMessageName(file.name);
  const label = file.label !== undefined ? ` label="${escapeMessageName(file.label)}"` : "";
  if (content === undefined) return `<file name="${name}"${label} bytes="${file.bytes}" />`;
  return `<file name="${name}"${label} bytes="${file.bytes}">\n${content}\n</file>`;
}

const tooLarge = (message: string, detail: ServiceError["detail"]): Outcome<never> => ({
  ok: false,
  error: {
    code: "too_large",
    message,
    action:
      "Shorten the message, send fewer or smaller files, or ask the user to raise the mailbox limits in the pelegate settings.",
    detail: { capacity: true, ...detail },
  },
});

function assemble(
  heading: MessageHeading,
  text: string,
  sections: readonly string[],
  order: PrepareOptions["fileOrder"],
): string {
  const body = `${heading}:\n${text}`;
  return (order === "textFirst" ? [body, ...sections] : [...sections, body]).join("\n\n");
}

/**
 * Renders `text` and `files`. Files are tried in order; one whose content fits within
 * `inlineLimitBytes` and the message limit is embedded, otherwise it stays a one-line reference
 * (or fails with `too_large`/`invalid_request` under `requireInline`). Never embeds part of a file.
 */
export function prepareMessage(
  heading: MessageHeading,
  text: string,
  files: readonly MessageFile[],
  options: PrepareOptions,
): Outcome<PreparedMessage> {
  if (!text.trim())
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: "The message is empty.",
        action: "Write the message text; files alone are not a message.",
      },
    };
  const measure = options.measure ?? utf8Bytes;
  const overLimit = (rendered: string) => measure(rendered) > options.limitBytes;
  const order = options.fileOrder;
  if (files.length === 0) {
    // Herdsman sends a file-less message unchanged, without a heading.
    return measure(text) > options.limitBytes
      ? tooLarge(
          `The message is ${measure(text)} bytes; the limit is ${options.limitBytes} bytes.`,
          {
            actual: measure(text),
            limit: options.limitBytes,
          },
        )
      : { ok: true, value: { text, attachments: [] } };
  }
  const sections = files.map((file) => renderMessageFile(file));
  const base = assemble(heading, text, sections, order);
  if (overLimit(base)) {
    return tooLarge(
      `The message is ${measure(base)} bytes; the limit is ${options.limitBytes} bytes.`,
      { actual: measure(base), limit: options.limitBytes },
    );
  }
  const transport = [...sections];
  const attachments: PreparedAttachment[] = files.map((file) => ({
    name: escapeMessageName(file.name),
    inline: false,
  }));
  for (const [index, file] of files.entries()) {
    const content = file.content;
    const cannot = (why: string): Outcome<never> | undefined =>
      options.requireInline
        ? {
            ok: false,
            error: {
              code: "too_large",
              message: `${file.name} cannot be embedded: ${why}.`,
              action:
                "Send a smaller UTF-8 text file, or reduce the other files and text, or raise the mailbox limits.",
              detail: { capacity: true, file: file.name },
            },
          }
        : undefined;
    if (content === undefined || file.bytes > options.inlineLimitBytes) {
      const failure = cannot(
        content === undefined
          ? "it is not readable UTF-8 text"
          : `it is ${file.bytes} bytes and the per-file limit is ${options.inlineLimitBytes} bytes`,
      );
      if (failure) return failure;
      continue;
    }
    const before = sections[index]!;
    sections[index] = renderMessageFile(file, content);
    if (overLimit(assemble(heading, text, sections, order))) {
      sections[index] = before;
      const failure = cannot("the message would exceed its size limit");
      if (failure) return failure;
      continue;
    }
    const marker = options.markerFor?.(index);
    transport[index] = renderMessageFile(file, marker ?? content);
    attachments[index] = {
      name: attachments[index]!.name,
      inline: true,
      text: content,
      ...(marker !== undefined ? { marker } : {}),
    };
  }
  return {
    ok: true,
    value: {
      text: assemble(heading, text, sections, order),
      ...(options.markerFor ? { transportText: assemble(heading, text, transport, order) } : {}),
      attachments,
    },
  };
}

/** One line per stored attachment, for tool results and the owner's view. */
export function summarizeAttachment(attachment: Attachment): string {
  switch (attachment.type) {
    case "file":
      return `${attachment.name} (${attachment.bytes} bytes, evidence ${attachment.evidenceId})`;
    case "inline":
      return `${attachment.name} (inline, ${utf8Bytes(attachment.content)} bytes)`;
    case "result":
      return attachment.binding.ref;
  }
}

export function summarizeAttachments(attachments: readonly Attachment[] | undefined): string[] {
  return (attachments ?? []).map(summarizeAttachment);
}
