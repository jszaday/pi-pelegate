// Renders the command table (commands.ts) as help text and as the generated command reference in
// docs/cli.md. Pure: the version arrives as a parameter, nothing is read from disk.

import {
  COMMANDS,
  ENV_VARS,
  EXIT_MEANINGS,
  PARENTS,
  findCommand,
  type CommandSpec,
  type EnvName,
  type Group,
} from "./commands.ts";

/** Help pages are wrapped to this many columns. */
export const HELP_WIDTH = 80; // pelegate-protocol: terminal width convention for help text

const INDENT = "  ";

/** Greedy word wrap of `text` into lines that, with `offset` columns before them, fit `width`. */
function wrap(text: string, width: number, offset = 0): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter((w) => w !== "")) {
    const candidate = line === "" ? word : `${line} ${word}`;
    if (line !== "" && offset + candidate.length > width) {
      lines.push(line);
      line = word;
    } else line = candidate;
  }
  if (line !== "") lines.push(line);
  return lines;
}

/** Wrapped paragraph, every line indented by `indent`. */
function paragraph(text: string, indent = ""): string[] {
  return wrap(text, HELP_WIDTH, indent.length).map((l) => indent + l);
}

/** Two columns: `label`, then `text` wrapped with a hanging indent. */
function columns(rows: readonly (readonly [string, string])[], indent = INDENT): string[] {
  const gap = 2; // pelegate-protocol: columns of space between the label and its text
  const labelWidth = Math.max(...rows.map(([label]) => label.length)) + gap;
  const start = indent.length + labelWidth;
  const out: string[] = [];
  for (const [label, text] of rows) {
    const [first = "", ...more] = wrap(text, HELP_WIDTH, start);
    out.push(`${indent}${label.padEnd(labelWidth)}${first}`.trimEnd());
    for (const line of more) out.push(`${" ".repeat(start)}${line}`);
  }
  return out;
}

/** `message <peer> <text...>`, `hook rewake`: what follows `pelegate` in a list. */
export function commandLabel(spec: CommandSpec): string {
  return [...spec.path, ...(spec.args === "" ? [] : [spec.args])].join(" ");
}

export function synopsis(spec: CommandSpec): string {
  const parts = ["pelegate", ...spec.path];
  for (const flag of spec.flags)
    parts.push(`[${flag.long}${flag.value === undefined ? "" : ` ${flag.value}`}]`);
  if (spec.text) parts.push("[--text]");
  if (spec.flagsEndAtPositional) parts.push("[--]");
  if (spec.args !== "") parts.push(spec.args);
  return parts.join(" ");
}

const GROUP_TITLES: Readonly<Record<Group, string>> = {
  peer: "PEER COMMANDS",
  claude: "CLAUDE CODE INTEGRATION (experimental)",
  freehand: "FREEHAND INTEGRATION (experimental)",
  other: "OTHER",
};
const GROUP_ORDER: readonly Group[] = ["peer", "claude", "freehand", "other"];

const GLOBAL_OPTIONS: readonly (readonly [string, string])[] = [
  ["-h, --help", "Show help (also valid after any command)"],
  ["-V, --version", "Print the version"],
  ["    --text", "Human-readable output instead of JSON (where supported)"],
];

/** The variables the listed commands read, in table order. */
function listedEnv(): EnvName[] {
  const used = new Set(COMMANDS.filter((c) => !c.hidden).flatMap((c) => c.env));
  return (Object.keys(ENV_VARS) as EnvName[]).filter((name) => used.has(name));
}

const envRows = (names: readonly EnvName[]): (readonly [string, string])[] =>
  names.map((name) => [name, ENV_VARS[name]]);

/** `pelegate --help`. */
export function renderOverview(): string {
  const out: string[] = [
    "pelegate - message and supervise agents in a herdr-core (hc) terminal tree",
    "",
    "USAGE",
    `${INDENT}pelegate [--text] <command> [args]`,
    `${INDENT}pelegate help [<command>...]`,
  ];
  for (const group of GROUP_ORDER) {
    const specs = COMMANDS.filter((c) => c.group === group && !c.hidden);
    if (specs.length === 0) continue;
    out.push("", GROUP_TITLES[group], ...columns(specs.map((c) => [commandLabel(c), c.summary])));
  }
  out.push("", "OPTIONS", ...columns(GLOBAL_OPTIONS));
  out.push(
    "",
    ...paragraph(
      "Run `pelegate help <command>` for details. Run inside an hc terminal; outside it peer commands fail with `peers_unavailable`.",
    ),
    "",
    "ENVIRONMENT",
    ...columns(envRows(listedEnv())),
    "",
    "EXIT CODES",
    ...columns(Object.entries(EXIT_MEANINGS)),
    "",
    "Docs: docs/cli.md in the pelegate repository",
  );
  return out.join("\n");
}

/** The words of `hook`-style groups: `hook` is a page of its own, listing its actions. */
function renderGroup(word: string): string | undefined {
  const parent = PARENTS[word];
  const members = COMMANDS.filter((c) => c.path.length > 1 && c.path[0] === word);
  if (parent === undefined || members.length === 0) return undefined;
  return [
    `pelegate ${word} <${members.map((c) => c.path[1]).join("|")}>`,
    "",
    ...paragraph(parent.description),
    "",
    "ACTIONS",
    ...columns(members.map((c) => [c.path.slice(1).join(" "), c.summary])),
    "",
    `Run \`pelegate ${word} <action> --help\` for an action's options.`,
  ].join("\n");
}

function renderCommandPage(spec: CommandSpec): string {
  const out: string[] = [synopsis(spec) + (spec.experimental ? "    [experimental]" : ""), ""];
  out.push(...paragraph(spec.description));
  const options: (readonly [string, string])[] = spec.flags.map((f) => [
    f.value === undefined ? f.long : `${f.long} ${f.value}`,
    f.summary,
  ]);
  if (spec.text) options.push(["--text", "Human-readable output instead of JSON."]);
  options.push(["-h, --help", "Show this help."]);
  out.push("", "OPTIONS", ...columns(options));
  if (!spec.text && spec.noTextReason !== undefined)
    out.push(...paragraph(`There is no --text mode: ${spec.noTextReason}.`, INDENT));
  out.push("", "EXAMPLES", ...spec.examples.map((e) => `${INDENT}${e}`));
  const codes = Object.entries(spec.exitCodes) as [string, string][];
  out.push("", "EXIT CODES", ...columns(codes));
  if (spec.env.length > 0) out.push("", "ENVIRONMENT", ...columns(envRows(spec.env)));
  return out.join("\n");
}

/**
 * The help page for `path`: empty for the overview, a command's words for its page, a group word
 * (`hook`) for the group page. Undefined when nothing is called that.
 */
export function renderHelp(path: readonly string[]): string | undefined {
  if (path.length === 0) return renderOverview();
  const spec = findCommand(path);
  if (spec !== undefined) return renderCommandPage(spec);
  if (path.length === 1) return renderGroup(path[0]!);
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// docs/cli.md

const MD_BEGIN = "<!-- generated:commands -->";
const MD_END = "<!-- /generated:commands -->";

const code = (text: string): string => `\`${text}\``;

/** Escapes `<` outside code spans, so `<peer>` is not read as an HTML tag. */
const esc = (text: string): string =>
  text
    .split(/(`[^`]*`)/)
    .map((part) => (part.startsWith("`") ? part : part.replaceAll("<", "\\<")))
    .join("");

function markdownCommand(spec: CommandSpec): string[] {
  const out = [`#### ${code(synopsis(spec))}${spec.experimental ? " (experimental)" : ""}`, ""];
  out.push(esc(spec.description), "");
  const options = spec.flags.map(
    (f) => [code(f.value === undefined ? f.long : `${f.long} ${f.value}`), f.summary] as const,
  );
  if (spec.text) options.push([code("--text"), "Human-readable output instead of JSON."]);
  if (options.length > 0) {
    out.push("Options:", "");
    for (const [name, meaning] of options) out.push(`- ${name}: ${esc(meaning)}`);
    out.push("");
  }
  if (!spec.text && spec.noTextReason !== undefined)
    out.push(`There is no \`--text\` mode: ${esc(spec.noTextReason)}.`, "");
  out.push("```sh", ...spec.examples, "```", "");
  out.push(
    `Exit codes: ${(Object.entries(spec.exitCodes) as [string, string][])
      .map(([codeNumber, meaning]) => `${codeNumber} ${esc(meaning)}`)
      .join("; ")}.`,
    "",
  );
  if (spec.env.length > 0) out.push(`Environment: ${spec.env.map(code).join(", ")}.`, "");
  return out;
}

/** The generated command reference (the text between the markers in docs/cli.md, markers included). */
export function renderMarkdown(): string {
  const out: string[] = [
    MD_BEGIN,
    "<!-- Generated from packages/pelegate/src/cli/commands.ts by `npm run docs:cli`; do not edit by hand. -->",
    "",
    "Options valid for every command: `-h` or `--help` shows help (also after any command), `-V` or `--version` prints the version, and `--text` selects human-readable output where the command has it. Unknown options exit 64.",
    "",
    "Exit codes: " +
      Object.entries(EXIT_MEANINGS)
        .map(([codeNumber, meaning]) => `${codeNumber} ${meaning}`)
        .join("; ") +
      ".",
    "",
    "### Environment",
    "",
    ...(Object.keys(ENV_VARS) as EnvName[]).map(
      (name) => `- ${code(name)}: ${esc(ENV_VARS[name])}`,
    ),
    "",
  ];
  const section = (title: string, specs: readonly CommandSpec[]) => {
    if (specs.length === 0) return;
    out.push(`### ${title}`, "");
    for (const spec of specs) out.push(...markdownCommand(spec));
  };
  const markdownTitles: Readonly<Record<Group, string>> = {
    peer: "Peer commands",
    claude: "Claude Code integration (experimental)",
    freehand: "FreeHand integration (experimental)",
    other: "Other commands",
  };
  for (const group of GROUP_ORDER)
    section(
      markdownTitles[group],
      COMMANDS.filter((c) => c.group === group && !c.hidden),
    );
  section(
    "Hook internals (run by Claude Code)",
    COMMANDS.filter((c) => c.hidden),
  );
  out.push(MD_END);
  return out.join("\n");
}

/** `doc` with its generated block replaced by `renderMarkdown()`; undefined when the markers are missing. */
export function spliceMarkdown(doc: string): string | undefined {
  const begin = doc.indexOf(MD_BEGIN);
  const end = doc.indexOf(MD_END);
  if (begin < 0 || end < begin) return undefined;
  return doc.slice(0, begin) + renderMarkdown() + doc.slice(end + MD_END.length);
}
