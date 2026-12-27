// Pure path and settings helpers shared by the store implementations. Nothing here reads the
// environment: roots arrive as constructor parameters.

import { createHash } from "node:crypto";
import type { NumericSettingsKey } from "../kinds/contract.ts";
import type { Settings } from "../settings/schema.ts";

/** Hex characters of sha256(scopeId\0label) kept as the mailbox directory name. */
export const MAILBOX_DIR_LENGTH = 32; // pelegate-protocol: changing it orphans every existing mailbox directory

/** The directory name `locate` produces, and the only names `scan` treats as mailboxes. */
export const MAILBOX_DIR_PATTERN = new RegExp(`^[0-9a-f]{${MAILBOX_DIR_LENGTH}}$`);

export function mailboxDirName(scopeId: string, label: string): string {
  return createHash("sha256")
    .update(`${scopeId}\0${label}`)
    .digest("hex")
    .slice(0, MAILBOX_DIR_LENGTH);
}

/**
 * What the names of a Claude Code child's own files in its mailbox start with: its queues and marks
 * (adapters/claude-queue.ts, cli/child-main.ts). A label started again drops every such file.
 */
export const CLAUDE_FILE_PREFIX = "claude-";

/** The name of one such file or directory. */
export const claudeFile = (name: string): string => `${CLAUDE_FILE_PREFIX}${name}`;

/** A peer inbox is one directory named by session id; ids with separators are refused. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Whether `sessionId` can name a peer inbox (non-empty, no path characters). */
export const isSessionId = (sessionId: string): boolean => SESSION_ID.test(sessionId);

/** Reads a numeric settings value by dotted key, such as `mailbox.protocolLimitBytes`. */
export function numericSetting(settings: Settings, key: NumericSettingsKey): number {
  const [section, field] = key.split(".") as [keyof Settings, string];
  return (settings[section] as unknown as Record<string, number>)[field]!;
}

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** UTF-8 byte length of a string. */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
