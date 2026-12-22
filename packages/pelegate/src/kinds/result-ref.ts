// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: the single parse/format implementation for `result:<label>#<n>`, shared by core and store as a contract helper.
//
// Pure. `<n>` is the result record's sequence number in the agent's to-owner mailbox direction
// (see result.ts), so refs are stable and need no separate counter.

import { LABEL_PATTERN } from "./patterns.ts";

const LABEL_RE = new RegExp(LABEL_PATTERN);
const LABEL_BODY = LABEL_PATTERN.replace(/^\^/, "").replace(/\$$/, "");
const RESULT_REF_RE = new RegExp(`^result:(${LABEL_BODY})#([1-9][0-9]*)$`);

export function isValidLabel(value: unknown): value is string {
  return typeof value === "string" && LABEL_RE.test(value);
}

export interface ResultRef {
  label: string;
  /** 1-based sequence number of the result record, per agent label. */
  index: number;
}

/** Parses `result:<label>#<n>`; undefined for anything else, including `#0` and `#01`. */
export function parseResultRef(input: string): ResultRef | undefined {
  const match = RESULT_REF_RE.exec(input);
  if (!match) return undefined;
  const [, label, digits] = match;
  const index = Number(digits);
  if (!Number.isSafeInteger(index)) return undefined;
  return { label: label!, index };
}

/** Throws when the label or index is invalid, so a bad ref is never written. */
export function formatResultRef(label: string, index: number): string {
  if (!isValidLabel(label))
    throw new Error(
      `cannot format a result ref for label ${JSON.stringify(label)}; it must match ${LABEL_PATTERN}, pass a label from delegate_agent`,
    );
  if (!Number.isSafeInteger(index) || index < 1)
    throw new Error(
      `cannot format a result ref with index ${index}; it must be a positive integer, pass the sequence number of the stored result record`,
    );
  return `result:${label}#${index}`;
}

/** The scope-qualified form stored in `ResultBinding.canonicalRef`: `<scopeId>/<label>#<n>`. */
export function canonicalResultRef(scopeId: string, label: string, seq: number): string {
  return `${scopeId}/${label}#${seq}`;
}
