// A small frontmatter parser for agent definitions that needs no YAML library and no pi. It reads
// exactly the subset definitions use: top-level `key: value` lines; plain, "double" and 'single'
// quoted scalars; booleans, null and numbers; inline `[a, b]` lists (which may span lines); block
// `- item` lists; and `#` comments. Anything else is an error naming the line and the field, so a
// definition pi would read differently is refused instead of misread.

export interface NeutralFrontmatter {
  frontmatter: Record<string, unknown>;
  body: string;
}

const BOM = "﻿";
const FENCE = "---";
const FENCE_LENGTH = 3; // pelegate-protocol: the length of the --- fence
const AFTER_OPEN_FENCE = 4; // pelegate-protocol: --- plus its newline
const FIRST_YAML_LINE = 2; // pelegate-protocol: the YAML starts on file line 2, after the opening fence
const VALUE_GROUP = 2; // pelegate-protocol: capture group of KEY holding the value
const KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*)|[ \t]*)$/u;
const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)$/u;
const DOUBLE_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  '"': '"',
  "\\": "\\",
  "/": "/",
};

class FrontmatterError extends Error {}

function fail(line: number, field: string, reason: string, action: string): never {
  throw new FrontmatterError(`frontmatter line ${line} field ${field}: ${reason}. ${action}`);
}

/** The text before an unquoted ` #` comment. */
function stripComment(text: string): string {
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === "'" && quote === "'" && text[i + 1] === "'") i++;
      else if (ch === quote) quote = "";
    } else if ((ch === '"' || ch === "'") && (i === 0 || /[\s[,]/u.test(text[i - 1]!))) quote = ch;
    else if (ch === "#" && (i === 0 || /\s/u.test(text[i - 1]!))) return text.slice(0, i);
  }
  return text;
}

function scalar(raw: string, line: number, field: string): unknown {
  const text = raw.trim();
  const unsupported = (what: string) =>
    fail(line, field, `${what} is not supported`, "Write a plain, quoted or [a, b] value");
  if (text.startsWith('"')) {
    let out = "";
    for (let i = 1; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '"') {
        if (text.slice(i + 1).trim()) unsupported("text after a closing quote");
        return out;
      }
      if (ch !== "\\") out += ch;
      else {
        const next = text[++i];
        const mapped = next === undefined ? undefined : DOUBLE_ESCAPES[next];
        if (mapped === undefined) unsupported(`the escape \\${next ?? ""}`);
        out += mapped;
      }
    }
    return fail(line, field, "a double-quoted string is not closed", "Add the closing quote");
  }
  if (text.startsWith("'")) {
    let out = "";
    for (let i = 1; i < text.length; i++) {
      if (text[i] !== "'") out += text[i];
      else if (text[i + 1] === "'") out += text[++i];
      else {
        if (text.slice(i + 1).trim()) unsupported("text after a closing quote");
        return out;
      }
    }
    return fail(line, field, "a single-quoted string is not closed", "Add the closing quote");
  }
  if (/^[{}&*!|>@`%,]/u.test(text) || text.startsWith("[") || /: |:$/u.test(text))
    unsupported(`the value ${JSON.stringify(text)}`);
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~" || text === "") return null;
  if (NUMBER.test(text)) return Number(text);
  return text;
}

/** Splits `a, "b, c", d` at commas outside quotes. */
function splitFlow(inner: string, line: number, field: string): string[] {
  const parts: string[] = [];
  let quote = "";
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"') current += inner[++i] ?? "";
      else if (ch === "'" && quote === "'" && inner[i + 1] === "'") current += inner[++i];
      else if (ch === quote) quote = "";
    } else if (ch === ",") {
      parts.push(current);
      current = "";
    } else {
      if ((ch === '"' || ch === "'") && !current.trim()) quote = ch;
      if (ch === "[" || ch === "{")
        fail(line, field, "nested lists and mappings are not supported", "Flatten the list");
      current += ch;
    }
  }
  if (quote) fail(line, field, "a quoted list item is not closed", "Add the closing quote");
  parts.push(current);
  const trimmed = parts.map((part) => part.trim());
  if (trimmed.at(-1) === "") trimmed.pop(); // a trailing comma
  return trimmed;
}

/** The open-bracket depth of a flow list in `text` (outside quotes); negative once a `]` has no `[`. */
function flowDepth(text: string): number {
  let quote = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === "'" && quote === "'" && text[i + 1] === "'") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depth++;
    else if (ch === "]") depth--;
    if (depth < 0) return -1;
  }
  return depth;
}

function parseYaml(yaml: string): Record<string, unknown> {
  const lines = yaml.split("\n");
  const out: Record<string, unknown> = {};
  // Frontmatter line n is file line n + 1: the opening fence is line 1.
  const at = (index: number) => index + FIRST_YAML_LINE;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) continue;
    const lineNo = at(i);
    const match = KEY.exec(stripComment(rawLine).trimEnd());
    if (!match)
      fail(
        lineNo,
        "(none)",
        `cannot read ${JSON.stringify(rawLine.trim())} as a top-level \`key: value\` line`,
        "Indented continuations, nested mappings and multi-line strings are not supported; put each field on one line",
      );
    const field = match[1]!;
    if (Object.hasOwn(out, field))
      fail(lineNo, field, "the field appears twice", "Delete the duplicate line");
    let value = (match[VALUE_GROUP] ?? "").trim();
    let start = i;
    if (value === "") {
      // `key:` with the list on the following indented line, as prettier wraps long lists.
      const j = lines.findIndex(
        (l, index) => index > i && l.trim() && !l.trimStart().startsWith("#"),
      );
      if (j > i && /^[ \t]+\[/u.test(lines[j]!)) {
        value = stripComment(lines[j]!).trim();
        start = j;
      }
    }
    if (value.startsWith("[")) {
      const first = at(start);
      let text = value;
      let last = start;
      while (flowDepth(text) > 0 && last + 1 < lines.length)
        text += ` ${stripComment(lines[++last]!).trim()}`;
      const depth = flowDepth(text);
      if (depth < 0)
        fail(first, field, "the list has an extra ]", "Remove the unmatched closing bracket");
      if (depth > 0 || !/\]\s*$/u.test(text))
        fail(first, field, "the [ list is not closed with ]", "Add the closing bracket");
      const inner = text.trim().slice(1, -1);
      out[field] = inner.trim()
        ? splitFlow(inner, first, field).map((item) => {
            if (!item) fail(first, field, "the list has an empty item", "Remove the extra comma");
            return scalar(item, first, field);
          })
        : [];
      i = last;
    } else if (value === "") {
      const items: unknown[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const next = lines[j]!;
        if (!next.trim() || next.trimStart().startsWith("#")) continue;
        const item = /^[ \t]*-(?:[ \t]+(.*)|[ \t]*)$/u.exec(stripComment(next).trimEnd());
        if (!item) break;
        items.push(scalar(item[1] ?? "", at(j), field));
      }
      if (items.length) {
        out[field] = items;
        i = j - 1;
      } else {
        const next = lines.slice(i + 1).find((l) => l.trim() && !l.trimStart().startsWith("#"));
        if (next !== undefined && /^[ \t]/u.test(next))
          fail(
            lineNo,
            field,
            "a nested mapping or multi-line value is not supported",
            "Put the value on the same line, or use `- item` lines for a list",
          );
        out[field] = null;
      }
    } else out[field] = scalar(value, lineNo, field);
  }
  return out;
}

/** Splits a definition file into frontmatter and body, like pi's parser for the supported subset. */
export function parseNeutralFrontmatter(content: string): NeutralFrontmatter {
  const normalized = (content.startsWith(BOM) ? content.slice(1) : content)
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n");
  const end = normalized.startsWith(FENCE) ? normalized.indexOf(`\n${FENCE}`, FENCE_LENGTH) : -1;
  if (end === -1) return { frontmatter: {}, body: normalized };
  return {
    frontmatter: parseYaml(normalized.slice(AFTER_OPEN_FENCE, end)),
    body: normalized.slice(end + AFTER_OPEN_FENCE).trim(),
  };
}
