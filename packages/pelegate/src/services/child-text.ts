// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: the execution-failure sanitizer of managed-agent-runtime.ts split out as a pure helper, byte-bounded text capping added, and injected owner records wrapped by the shared sender envelope.
//
// Pure text helpers of the child runtime: what a child injects into its own session, and what it
// writes into a result.

import { summarizeAttachments } from "../core/message-prep.ts";
import type { InterruptRecord, ReplyRecord, RequestRecord, SteerRecord } from "../ports/records.ts";
import { envelope } from "./shared/envelope.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const UTF8_CONTINUATION_MASK = 0xc0; // pelegate-protocol: UTF-8 continuation-byte test, high two bits
const UTF8_CONTINUATION = 0x80; // pelegate-protocol: UTF-8 continuation-byte prefix 10xxxxxx

/** Records the owner sends to a child: the ones a child injects. */
export type OwnerToChildRecord = RequestRecord | SteerRecord | InterruptRecord | ReplyRecord;

/** `definition:label`, as herdsman's displayIdentity. */
export function displayIdentity(definition: string, label: string): string {
  return `${definition}:${label}`;
}

/**
 * Cuts `text` to at most `maxBytes` UTF-8 bytes without splitting a character. Returns the text
 * unchanged, with `truncated: false`, when it already fits.
 */
export function cutToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = Math.max(0, maxBytes);
  // Back off to the start of the character the cut would split (continuation bytes are 10xxxxxx).
  while (end > 0 && (bytes[end]! & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION) end--;
  return { text: decoder.decode(bytes.subarray(0, end)), truncated: true };
}

const TRUNCATION_MARKER = "… [truncated]";

/** Bounds `text` to `maxBytes`, the marker included. */
export function boundText(text: string, maxBytes: number): string {
  const markerBytes = encoder.encode(TRUNCATION_MARKER).length;
  const cut = cutToBytes(text, maxBytes);
  if (!cut.truncated) return text;
  return `${cutToBytes(text, Math.max(0, maxBytes - markerBytes)).text}${TRUNCATION_MARKER}`;
}

/**
 * Makes a model or provider error safe to put in a result: control characters and ANSI escapes
 * removed, credentials redacted, whitespace collapsed. Ported from herdsman's
 * executionFailureMessage.
 */
export function sanitizeErrorText(raw: string): string {
  return (
    raw
      // oxlint-disable-next-line no-control-regex -- stripping terminal escapes is the point
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/\p{Cc}/gu, " ")
      .replace(/\b(Bearer|Basic)\s+[^\s,"';}]+/gi, "$1 [REDACTED]")
      // Userinfo of any URL, up to the last "@" before the path: anchored on the literal "://", so
      // the scan stays linear and a URL attached to an option (`-xhttp://u:p@host`) is still found.
      .replace(/(:\/\/)[^\s/]*@/g, "$1[REDACTED]@")
      // `curl -u user:pass` and `--password value` (the space-separated forms).
      .replace(/(\s(?:-u|--user)\s+)[^\s:]+:\S+/g, "$1[REDACTED]")
      .replace(
        /(--[A-Za-z-]{0,30}(?:password|passwd|token|secret|api-?key)\s+)(?!\[REDACTED\])\S+/gi,
        "$1[REDACTED]",
      )
      .replace(
        /([?&](?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|secret|authorization|password|cookie)=)[^&#\s]*/gi,
        "$1[REDACTED]",
      )
      // A name holding a keyword, with a bounded suffix (`PGPASSWORD=`, `AWS_SECRET_ACCESS_KEY=`);
      // the bound keeps a long run of keywords from scanning quadratically.
      .replace(
        /((?:api[_-]?key|token|secret|authorization|password|passwd|cookie)[A-Za-z0-9_]{0,40}["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi,
        "$1[REDACTED]",
      )
      .replace(/\b(?:sk[-_]|pk[-_]|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]+/g, "[REDACTED]")
      .replace(/\s+/g, " ")
      .trim()
  );
}

const HEADINGS: Record<OwnerToChildRecord["kind"], string> = {
  request: "request",
  steer: "steer",
  interrupt: "interrupt",
  reply: "reply",
};

/** The startup line telling a child who it is; `depth` is added when the caller knows it. */
function selfLine(label: string, depth: number | undefined): string {
  const where = depth === undefined ? "" : ` at depth ${depth}`;
  return `You are agent "${label}"${where}; your owner addresses you as "${label}".`;
}

/**
 * The exact text a child injects for an owner record (amendments R14, FM-04): the shared sender
 * envelope with its notice that this is not user approval, around the record text and a one-line
 * list of its attachments. The body is neutralized by the envelope, so a hostile text cannot close
 * it or claim the user's authority outside it.
 */
export function injectedText(record: OwnerToChildRecord, depth?: number): string {
  const lines = summarizeAttachments(record.attachments);
  const text =
    record.kind === "request" ? `${selfLine(record.label, depth)}\n\n${record.text}` : record.text;
  const body =
    lines.length === 0
      ? text
      : `${text}\n\nAttachments (read with read_evidence):\n${lines.map((l) => `- ${l}`).join("\n")}`;
  return envelope({ from: { role: "owner" }, kind: HEADINGS[record.kind], body });
}

/** Hidden guidance sent once when context pressure retires a session (herdsman's instruction, workspace and supervisor wording removed). */
export const CONTEXT_RETIREMENT_INSTRUCTION =
  "Context pressure has retired this session. Do not start new work or new agents. Finish the current coherent operation at the next safe point. Avoid nonessential tool calls and validation; perform only what is needed for a reliable handoff. Resolve already-running dependent work, then complete this assignment with a self-contained handoff covering completed work, current state, relevant files, validation performed, unresolved issues, and exact next steps. This session will not be continued or forked.";

/** The short form sent again when an overflow compaction hits an already guided session. */
export const CONTEXT_RETIREMENT_REMINDER =
  "This session is retired. Do not start new work or agents. Finish the current assignment and return a self-contained handoff.";
