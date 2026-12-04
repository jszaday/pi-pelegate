// Minimal YAML-frontmatter reader for agent definition files (pelegate has no yaml dependency).
// Supports what herdsman definitions use: scalars (plain, quoted), booleans, null, numbers, flow
// lists `[a, b]` (also across lines), block lists, nested block mappings and `|` / `>` text blocks.
// Anchors, tags, merge keys, multi-document streams and complex keys are rejected with an error.

export type YamlValue =
  | string
  | number
  | boolean
  | null
  | YamlValue[]
  | { [key: string]: YamlValue };

export interface ParsedFrontmatter {
  frontmatter: { [key: string]: YamlValue };
  body: string;
  /** True when the file opened with a closed `---` fence. */
  hadFrontmatter: boolean;
}

const PAIR = 2; // pelegate-protocol: YAML escapes (\\x) and doubled quotes ('') span two characters
const FENCE = "---";
const FENCE_AND_NEWLINE = FENCE.length + 1; // pelegate-protocol: fence line plus its newline
const CLOSING_FENCE = "\n---";

const normalizeNewlines = (value: string) => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

export function parseFrontmatter(content: string): ParsedFrontmatter {
  const normalized = normalizeNewlines(content.replace(/^﻿/u, ""));
  if (!normalized.startsWith("---"))
    return { frontmatter: {}, body: normalized, hadFrontmatter: false };
  const end = normalized.indexOf(CLOSING_FENCE, FENCE.length);
  if (end === -1) return { frontmatter: {}, body: normalized, hadFrontmatter: false };
  const yaml = normalized.slice(FENCE_AND_NEWLINE, end);
  const body = normalized.slice(end + CLOSING_FENCE.length).trim();
  return { frontmatter: yaml.trim() ? parseYamlMapping(yaml) : {}, body, hadFrontmatter: true };
}

interface Line {
  indent: number;
  text: string;
  no: number;
}

class YamlError extends Error {}

function fail(no: number, reason: string): never {
  throw new YamlError(
    `frontmatter line ${no + 1}: ${reason}. Fix the YAML syntax of the definition.`,
  );
}

function parseYamlMapping(yaml: string): { [key: string]: YamlValue } {
  const raw = yaml.split("\n");
  const lines: Line[] = [];
  raw.forEach((text, no) => {
    if (!text.trim() || text.trimStart().startsWith("#")) return;
    if (text.startsWith("\t")) fail(no, "tab indentation is not allowed");
    lines.push({ indent: text.length - text.trimStart().length, text: text.trim(), no });
  });
  const reader = new Reader(lines, raw);
  const value = reader.block(lines[0]?.indent ?? 0);
  if (reader.pos < lines.length) fail(lines[reader.pos]!.no, "unexpected content");
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new YamlError(
      "frontmatter must be a YAML mapping. Write `key: value` lines between the --- fences.",
    );
  return value;
}

class Reader {
  pos = 0;
  private readonly lines: Line[];
  private readonly raw: string[];
  constructor(lines: Line[], raw: string[]) {
    this.lines = lines;
    this.raw = raw;
  }

  block(indent: number): YamlValue {
    const first = this.lines[this.pos]!;
    if (first.text.startsWith("- ") || first.text === "-") return this.sequence(indent);
    return this.mapping(indent);
  }

  private sequence(indent: number): YamlValue[] {
    const out: YamlValue[] = [];
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos]!;
      if (line.indent !== indent || !(line.text.startsWith("- ") || line.text === "-")) break;
      const rest = line.text.replace(/^-\s*/u, "");
      this.pos += 1;
      if (rest === "") {
        const next = this.lines[this.pos];
        out.push(next && next.indent > indent ? this.block(next.indent) : null);
      } else if (/^[^'"[{#][^:]*:(\s|$)/u.test(rest)) {
        fail(line.no, "mappings inside lists are not supported");
      } else {
        out.push(this.scalarOrFlow(rest, line));
      }
    }
    return out;
  }

  private mapping(indent: number): { [key: string]: YamlValue } {
    const out: { [key: string]: YamlValue } = {};
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos]!;
      if (line.indent < indent) break;
      if (line.indent > indent) fail(line.no, "unexpected indentation");
      const match =
        /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:#'"\-[{][^:]*?|-[^\s:][^:]*?)\s*:(?:\s+(.*))?$/u.exec(
          line.text,
        );
      if (!match) fail(line.no, "expected `key: value`");
      const key = String(this.scalar(match[1]!, line));
      if (Object.hasOwn(out, key)) fail(line.no, `duplicate key ${JSON.stringify(key)}`);
      const rest = (match.at(-1) ?? "").trim();
      this.pos += 1;
      if (key === "__proto__") fail(line.no, "key __proto__ is not allowed");
      if (rest === "" || rest.startsWith("#")) {
        const next = this.lines[this.pos];
        if (
          next &&
          (next.indent > indent || (next.indent === indent && next.text.startsWith("- ")))
        ) {
          if (next.indent > indent && /^[[{]/u.test(next.text)) {
            this.pos += 1;
            out[key] = this.scalarOrFlow(next.text, next);
          } else out[key] = this.block(next.indent);
        } else out[key] = null;
      } else if (/^[|>][+-]?$/u.test(rest)) {
        out[key] = this.textBlock(rest, indent, line);
      } else {
        out[key] = this.scalarOrFlow(rest, line);
      }
    }
    return out;
  }

  private textBlock(header: string, parentIndent: number, at: Line): string {
    const startNo = at.no + 1;
    const collected: string[] = [];
    let blockIndent = -1;
    let no = startNo;
    for (; no < this.raw.length; no++) {
      const text = this.raw[no]!;
      if (!text.trim()) {
        collected.push("");
        continue;
      }
      const indent = text.length - text.trimStart().length;
      if (indent <= parentIndent) break;
      if (blockIndent < 0) blockIndent = indent;
      collected.push(text.slice(Math.min(blockIndent, indent)));
    }
    while (this.pos < this.lines.length && this.lines[this.pos]!.no < no) this.pos += 1;
    while (collected.length && collected[collected.length - 1] === "") collected.pop();
    const folded = header.startsWith(">");
    const text = folded
      ? collected.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ")
      : collected.join("\n");
    return header.endsWith("-") || collected.length === 0 ? text : `${text}\n`;
  }

  private scalarOrFlow(text: string, at: Line): YamlValue {
    if (text.startsWith("[") || text.startsWith("{")) {
      let source = text;
      let no = at.no;
      while (!balanced(source) && this.pos < this.lines.length) {
        const next = this.lines[this.pos]!;
        source += ` ${next.text.replace(/\s+#.*$/u, "")}`;
        no = next.no;
        this.pos += 1;
      }
      if (!balanced(source)) fail(no, "unterminated flow collection");
      const flow = new Flow(source, at);
      const value = flow.value();
      flow.end();
      return value;
    }
    return this.scalar(stripComment(text), at);
  }

  scalar(text: string, at: Line): YamlValue {
    return scalar(text, at);
  }
}

function stripComment(text: string): string {
  if (/^["']/u.test(text)) {
    const quote = text[0]!;
    let i = 1;
    for (; i < text.length; i++) {
      if (quote === '"' && text[i] === "\\") i += 1;
      else if (text[i] === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else break;
      }
    }
    return text.slice(0, i + 1);
  }
  return text.replace(/\s+#.*$/u, "").trim();
}

function balanced(source: string): boolean {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") depth -= 1;
  }
  return depth <= 0 && !quote;
}

function scalar(text: string, at: Line): YamlValue {
  const t = text.trim();
  if (t.startsWith('"')) {
    if (!t.endsWith('"') || t.length < PAIR) fail(at.no, "unterminated double-quoted string");
    try {
      return JSON.parse(t) as string;
    } catch {
      fail(at.no, "invalid escape in double-quoted string");
    }
  }
  if (t.startsWith("'")) {
    if (!t.endsWith("'") || t.length < PAIR) fail(at.no, "unterminated single-quoted string");
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[&*!]/u.test(t)) fail(at.no, "anchors, aliases and tags are not supported");
  if (t === "" || t === "~" || t === "null" || t === "Null" || t === "NULL") return null;
  if (/^(true|True|TRUE)$/u.test(t)) return true;
  if (/^(false|False|FALSE)$/u.test(t)) return false;
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/u.test(t)) return Number(t);
  return t;
}

class Flow {
  private i = 0;
  private readonly s: string;
  private readonly at: Line;
  constructor(s: string, at: Line) {
    this.s = s;
    this.at = at;
  }

  private ws() {
    while (/\s/u.test(this.s[this.i] ?? "")) this.i += 1;
  }

  end() {
    this.ws();
    if (this.i < this.s.length) fail(this.at.no, "unexpected text after flow collection");
  }

  value(): YamlValue {
    this.ws();
    const c = this.s[this.i];
    if (c === "[") {
      this.i += 1;
      const out: YamlValue[] = [];
      for (;;) {
        this.ws();
        if (this.s[this.i] === "]") {
          this.i += 1;
          return out;
        }
        out.push(this.value());
        this.ws();
        if (this.s[this.i] === ",") this.i += 1;
        else if (this.s[this.i] !== "]") fail(this.at.no, "expected , or ] in list");
      }
    }
    if (c === "{") {
      this.i += 1;
      const out: { [key: string]: YamlValue } = {};
      for (;;) {
        this.ws();
        if (this.s[this.i] === "}") {
          this.i += 1;
          return out;
        }
        const key = String(this.item(true));
        this.ws();
        if (this.s[this.i] !== ":") fail(this.at.no, "expected : in mapping");
        this.i += 1;
        if (key === "__proto__") fail(this.at.no, "key __proto__ is not allowed");
        out[key] = this.value();
        this.ws();
        if (this.s[this.i] === ",") this.i += 1;
        else if (this.s[this.i] !== "}") fail(this.at.no, "expected , or } in mapping");
      }
    }
    return this.item(false);
  }

  private item(isKey: boolean): YamlValue {
    this.ws();
    const c = this.s[this.i];
    if (c === '"' || c === "'") {
      const start = this.i;
      this.i += 1;
      while (this.i < this.s.length) {
        if (c === '"' && this.s[this.i] === "\\") this.i += PAIR;
        else if (this.s[this.i] === c) {
          if (c === "'" && this.s[this.i + 1] === "'") this.i += PAIR;
          else break;
        } else this.i += 1;
      }
      this.i += 1;
      return scalar(this.s.slice(start, this.i), this.at);
    }
    const stop = isKey ? /[:,\]}]/u : /[,\]}]/u;
    const start = this.i;
    while (this.i < this.s.length && !stop.test(this.s[this.i]!)) this.i += 1;
    return scalar(this.s.slice(start, this.i), this.at);
  }
}
