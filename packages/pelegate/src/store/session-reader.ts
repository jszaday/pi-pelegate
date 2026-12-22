// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: pi-free JSONL parsing replaces pi's SessionManager/buildSessionProjection (the store layer never imports pi), transcript limits come from transcript.* settings, and the result is structured entries instead of one string.

import { readdirSync, realpathSync, statSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { UUID_BODY } from "../kinds/patterns.ts";
import type { Settings } from "../settings/schema.ts";
import type {
  SessionFileInfo,
  SessionReader,
  Transcript,
  TranscriptEntry,
} from "../ports/store.ts";
import { byteLength, isNotFound } from "./paths.ts";

/** pi's current session file format (`CURRENT_SESSION_VERSION` in pi's session manager). */
export const SESSION_FORMAT_VERSION = 3; // pelegate-protocol: pi session file format this reader understands

/**
 * `customType` of the session entry the child runtime writes when it retires a session after
 * context pressure; its `data.sessionId` names the retired session (herdsman's
 * `pi-herdsman-agent-context-retired`, renamed).
 */
export const CONTEXT_RETIRED_ENTRY = "pelegate-agent-context-retired";

const SESSIONS_DIR = "sessions";
const SESSION_ID = new RegExp(`^${UUID_BODY}$`);
const SESSION_FILE = new RegExp(`_(${UUID_BODY})\\.jsonl$`);
const TOOL_RESULT_OMISSION = "\n[... middle of tool result omitted ...]\n";
const UTF8_CONTINUATION_MASK = 0xc0; // pelegate-protocol: UTF-8 continuation-byte test, high two bits
const UTF8_CONTINUATION = 0x80; // pelegate-protocol: UTF-8 continuation-byte prefix 10xxxxxx
const HALF = 2; // pelegate-protocol: head and tail share a truncated tool result equally

export interface FileSessionReaderOptions {
  /** pi's agent directory; sessions live under `<agentDir>/sessions/<encoded-cwd>/`. */
  agentDir: string;
  settings: () => Settings;
}

interface Header {
  id: string;
  cwd: string;
  timestamp?: string;
}

type Raw = Record<string, any>;

export class FileSessionReader implements SessionReader {
  readonly #o: FileSessionReaderOptions;

  constructor(options: FileSessionReaderOptions) {
    this.#o = options;
  }

  async locate(
    ref: { path: string } | { sessionId: string },
    signal?: AbortSignal,
  ): Promise<SessionFileInfo | undefined> {
    signal?.throwIfAborted();
    const path = "path" in ref ? ref.path : this.#findById(ref.sessionId);
    if (!path) return undefined;
    let real: string;
    try {
      real = realpathSync(path);
      if (!statSync(real).isFile()) return undefined;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    const { header, entries } = await this.#load(real, signal);
    return info(real, header, entries);
  }

  async read(path: string, signal?: AbortSignal): Promise<Transcript> {
    signal?.throwIfAborted();
    let real: string;
    try {
      real = realpathSync(path);
    } catch (error) {
      throw new Error(
        `Persisted Pi session ${path} is unavailable (${(error as Error).message}); the agent has not saved a session yet, or the file was removed`,
        { cause: error },
      );
    }
    const { header, entries, truncated: fileTruncated } = await this.#load(real, signal);
    const session = info(real, header, entries);
    const { transcript } = this.#o.settings();
    const projected = project(entries, transcript.toolResultMaxBytes);
    const bounded = keepTail(projected.entries, transcript.maxBytes);
    return {
      session,
      entries: bounded.entries,
      truncated: fileTruncated || projected.truncated || bounded.truncated,
    };
  }

  #findById(sessionId: string): string | undefined {
    if (!SESSION_ID.test(sessionId)) return undefined;
    const root = join(this.#o.agentDir, SESSIONS_DIR);
    let directories: string[];
    try {
      directories = readdirSync(root);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    for (const directory of directories) {
      let names: string[];
      try {
        names = readdirSync(join(root, directory));
      } catch {
        continue;
      }
      const hit = names.find((name) => SESSION_FILE.exec(name)?.[1] === sessionId);
      if (hit) return join(root, directory, hit);
    }
    return undefined;
  }

  /**
   * Reads the header and entries of a session file. A file no larger than
   * `transcript.sessionFileMaxBytes` is read whole; a larger one is read from its header line plus
   * the last `transcript.sessionFileMaxBytes` bytes, so `truncated` is set.
   */
  async #load(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ header: Header; entries: Raw[]; truncated: boolean }> {
    const { sessionFileMaxBytes } = this.#o.settings().transcript;
    const { readChunkBytes } = this.#o.settings().launch;
    const file = await open(path, "r");
    let header: Raw | undefined;
    let rest: Raw[];
    let truncated: boolean;
    try {
      const { size } = await file.stat();
      signal?.throwIfAborted();
      const start = Math.max(0, size - sessionFileMaxBytes);
      truncated = start > 0;
      if (truncated) {
        header = parseLines(await readHeadLine(file, start, readChunkBytes, signal))[0];
        const tail = await readRange(file, start, size, readChunkBytes, signal);
        // The tail starts mid-line, so its first line is partial and is dropped.
        const firstNewline = tail.indexOf("\n");
        rest = parseLines(firstNewline < 0 ? "" : tail.subarray(firstNewline + 1).toString("utf8"));
      } else {
        const parsed = parseLines(
          (await readRange(file, 0, size, readChunkBytes, signal)).toString("utf8"),
        );
        header = parsed[0];
        rest = parsed.slice(1);
      }
    } finally {
      await file.close();
    }
    if (
      !header ||
      header.type !== "session" ||
      header.version !== SESSION_FORMAT_VERSION ||
      typeof header.id !== "string" ||
      typeof header.cwd !== "string" ||
      !header.cwd.trim()
    )
      throw new Error(
        `Pi session file ${path} has no current session header (version ${SESSION_FORMAT_VERSION} with id and cwd); it was written by a different pi version or is not a session file, so delegate a fresh agent instead`,
      );
    if (rest.some((entry) => entry.type === "session"))
      throw new Error(
        `Pi session file ${path} contains a second session header; the file is corrupt, so delegate a fresh agent instead`,
      );
    return {
      header: { id: header.id, cwd: header.cwd, timestamp: header.timestamp },
      entries: rest,
      truncated,
    };
  }
}

function info(path: string, header: Header, entries: readonly Raw[]): SessionFileInfo {
  const created = header.timestamp ? Date.parse(header.timestamp) : Number.NaN;
  return {
    path,
    sessionId: header.id,
    cwd: header.cwd,
    ...(Number.isNaN(created) ? {} : { createdAt: created }),
    retired: entries.some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === CONTEXT_RETIRED_ENTRY &&
        entry.data?.sessionId === header.id,
    ),
  };
}

/** Bytes `[start, end)` of the file, read in chunks of at most `chunk` bytes. */
async function readRange(
  file: FileHandle,
  start: number,
  end: number,
  chunk: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const out = Buffer.alloc(end - start);
  let filled = 0;
  while (filled < out.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(
      out,
      filled,
      Math.min(chunk, out.length - filled),
      start + filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return out.subarray(0, filled);
}

/** The first line of the file, read in chunks and searched no further than `limit` bytes. */
async function readHeadLine(
  file: FileHandle,
  limit: number,
  chunk: number,
  signal?: AbortSignal,
): Promise<string> {
  const parts: Buffer[] = [];
  for (let at = 0; at < limit;) {
    const part = await readRange(file, at, Math.min(limit, at + chunk), chunk, signal);
    if (part.length === 0) break;
    const newline = part.indexOf("\n");
    if (newline >= 0) {
      parts.push(part.subarray(0, newline));
      break;
    }
    parts.push(part);
    at += part.length;
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Malformed lines are skipped, as pi's own loader does. */
function parseLines(text: string): Raw[] {
  const out: Raw[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) out.push(value as Raw);
    } catch {
      // skipped
    }
  }
  return out;
}

/** Text of a message `content`: a string, or the text parts of a part list. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
}

/**
 * The entries on the current branch (from the last entry back through `parentId`, falling back to
 * file order when ids are absent), as transcript entries. Simplification of pi's projection:
 * every message on the branch is kept, and compaction or branch summaries appear where they sit.
 */
function project(
  entries: readonly Raw[],
  toolResultMaxBytes: number,
): { entries: TranscriptEntry[]; truncated: boolean } {
  const byId = new Map<string, Raw>();
  for (const entry of entries) if (typeof entry.id === "string") byId.set(entry.id, entry);
  let branch: Raw[] = [...entries];
  const leaf = entries.at(-1);
  if (leaf && typeof leaf.id === "string") {
    const path: Raw[] = [];
    const seen = new Set<string>();
    for (let at: Raw | undefined = leaf; at && !seen.has(at.id); at = byId.get(at.parentId)) {
      seen.add(at.id);
      path.push(at);
    }
    branch = path.reverse();
  }
  const out: TranscriptEntry[] = [];
  let truncated = false;
  for (const entry of branch) {
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    const stamp = Number.isNaN(at) ? {} : { at };
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
      if (summary)
        out.push({
          role: "custom",
          text: `${entry.type === "compaction" ? "compaction" : "branch"} summary:\n${summary}`,
          ...stamp,
        });
    } else if (entry.type === "custom_message") {
      const text = contentText(entry.content).trim();
      if (text) out.push({ role: "custom", text, ...stamp });
    } else if (entry.type === "message" && entry.message) {
      const message = entry.message as Raw;
      if (message.role === "user") {
        const text = contentText(message.content).trim();
        if (text) out.push({ role: "user", text, ...stamp });
      } else if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part?.type === "text" && typeof part.text === "string" && part.text.trim())
            out.push({ role: "assistant", text: part.text.trim(), ...stamp });
          else if (part?.type === "toolCall")
            out.push({
              role: "tool",
              toolName: String(part.name),
              text: JSON.stringify(part.arguments),
              ...stamp,
            });
        }
      } else if (message.role === "toolResult") {
        const result = truncateMiddle(contentText(message.content).trim(), toolResultMaxBytes);
        truncated ||= result.truncated;
        out.push({
          role: "tool",
          toolName: String(message.toolName),
          text: `${message.isError ? "[error] " : ""}${result.text}`,
          ...stamp,
        });
      }
    }
  }
  return { entries: out, truncated };
}

const isContinuation = (byte: number) => (byte & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION;

/** Keep the head and tail of an oversized tool result with a marker between, on character edges. */
function truncateMiddle(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  const payload = Math.max(0, maxBytes - byteLength(TOOL_RESULT_OMISSION));
  const headBudget = Math.ceil(payload / HALF);
  const tailBudget = Math.floor(payload / HALF);
  let headEnd = headBudget;
  while (headEnd > 0 && isContinuation(bytes[headEnd]!)) headEnd--;
  let tailStart = bytes.length - tailBudget;
  while (tailStart < bytes.length && isContinuation(bytes[tailStart]!)) tailStart++;
  return {
    text:
      bytes.subarray(0, headEnd).toString("utf8") +
      TOOL_RESULT_OMISSION +
      bytes.subarray(tailStart).toString("utf8"),
    truncated: true,
  };
}

/** Keep the newest entries that fit in `maxBytes`; cut the head of the oldest kept one if needed. */
function keepTail(
  entries: readonly TranscriptEntry[],
  maxBytes: number,
): { entries: TranscriptEntry[]; truncated: boolean } {
  const kept: TranscriptEntry[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const size = byteLength(entry.text);
    if (used + size <= maxBytes) {
      kept.push(entry);
      used += size;
      continue;
    }
    const room = maxBytes - used;
    if (kept.length === 0 && room > 0) {
      const bytes = Buffer.from(entry.text, "utf8");
      let from = bytes.length - room;
      while (from < bytes.length && isContinuation(bytes[from]!)) from++;
      kept.push({ ...entry, text: bytes.subarray(from).toString("utf8") });
    }
    kept.reverse();
    return { entries: kept, truncated: true };
  }
  kept.reverse();
  return { entries: kept, truncated: false };
}
