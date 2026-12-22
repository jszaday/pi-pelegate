// Record filenames: `<seq>-<prefix>-<id>.json`, with `seq` zero-padded so a lexical directory sort
// is the sequence order. The single source for writing and parsing them.

import { UUID_BODY } from "./patterns.ts";

/** Digits in the padded sequence number; room for 10^12 records per mailbox direction. */
const SEQ_DIGITS = 12; // pelegate-protocol: filename width, changing it breaks existing mailboxes

const NAME = new RegExp(
  `^(?<seq>\\d{${SEQ_DIGITS}})-(?<prefix>[a-z][a-z-]*)-(?<id>${UUID_BODY})\\.json$`,
);

/** Throws when `seq` is not a positive integer that fits SEQ_DIGITS, or `prefix`/`id` are malformed. */
export function recordFileName(prefix: string, seq: number, id: string): string {
  const digits = String(seq);
  if (!Number.isSafeInteger(seq) || seq < 1 || digits.length > SEQ_DIGITS)
    throw new Error(
      `record sequence ${seq} is out of range; the mailbox is corrupt or full, remove it with stop_agent`,
    );
  const name = `${digits.padStart(SEQ_DIGITS, "0")}-${prefix}-${id}.json`;
  if (!NAME.test(name))
    throw new Error(
      `record filename ${JSON.stringify(name)} is malformed; the prefix must be kebab-case and the id a lowercase UUID from IdGen`,
    );
  return name;
}

/** Parses a record filename, or returns undefined for anything else (temp files, state). */
export function parseRecordFileName(
  name: string,
): { seq: number; prefix: string; id: string } | undefined {
  const g = NAME.exec(name)?.groups;
  if (!g) return undefined;
  const seq = Number(g.seq);
  if (seq < 1) return undefined;
  return { seq, prefix: g.prefix!, id: g.id! };
}
