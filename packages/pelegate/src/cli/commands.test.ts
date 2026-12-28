import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./args.ts";
import { COMMANDS, EXIT_MEANINGS, findCommand, keyOf, type CommandSpec } from "./commands.ts";
import { HELP_WIDTH, renderHelp, renderMarkdown, spliceMarkdown, synopsis } from "./help.ts";

/** What is wrong with an entry that would ship as a help page; empty when it is complete. */
function problems(spec: CommandSpec): string[] {
  const out: string[] = [];
  const name = spec.path.join(" ");
  if (spec.summary.trim() === "") out.push(`${name}: empty summary`);
  if (spec.description.trim() === "") out.push(`${name}: empty description`);
  if (spec.examples.length === 0) out.push(`${name}: no example`);
  if (Object.keys(spec.exitCodes).length === 0) out.push(`${name}: no exit codes`);
  for (const code of Object.keys(spec.exitCodes))
    if (!(code in EXIT_MEANINGS)) out.push(`${name}: exit code ${code} is not an EXIT_* constant`);
  if (!spec.text && (spec.noTextReason ?? "") === "") out.push(`${name}: no --text and no reason`);
  return out;
}

const wide = (text: string): string[] =>
  text.split("\n").filter((line) => line.length > HELP_WIDTH);

test("every command entry is complete, and the check can fail", () => {
  for (const spec of COMMANDS) assert.deepEqual(problems(spec), [], spec.key);
  const spec = COMMANDS[0]!;
  assert.ok(problems({ ...spec, summary: "" }).length > 0);
  assert.ok(problems({ ...spec, examples: [] }).length > 0);
  assert.ok(problems({ ...spec, exitCodes: { 7: "nope" } as never }).length > 0);
});

test("each entry builds the Command whose key it carries", () => {
  const samples = { message: ["bob", "hi"], "trace export": ["out.json"] } as Record<
    string,
    string[]
  >;
  for (const spec of COMMANDS) {
    if (spec.build === undefined) continue;
    const built = spec.build({ flags: new Map(), positionals: samples[spec.key] ?? [] });
    assert.ok("command" in built, spec.key);
    assert.equal(keyOf(built.command), spec.key);
  }
  assert.ok(findCommand(["hook", "rewake"]));
  assert.equal(findCommand(["hook"]), undefined);
});

test("--help and help <words> reach every entry, hidden ones included", () => {
  for (const spec of COMMANDS) {
    const viaFlag = parseArgs([...spec.path, "--help"]);
    const viaHelp = parseArgs(["help", ...spec.path]);
    assert.ok(!viaFlag.ok && viaFlag.help, spec.key);
    assert.ok(!viaHelp.ok && viaHelp.help, spec.key);
    assert.equal(viaFlag.message, viaHelp.message, spec.key);
    assert.ok(viaFlag.message.startsWith(synopsis(spec).split("[")[0]!.trimEnd()), spec.key);
  }
});

test("the overview lists exactly the entries that are not hidden", () => {
  const overview = renderHelp([])!;
  for (const spec of COMMANDS) {
    const label = spec.path.join(" ");
    const listed = overview
      .split("\n")
      .some((line) => line.startsWith(`  ${label} `) || line === `  ${label}`);
    assert.equal(listed, spec.hidden !== true, label);
  }
  assert.match(overview, /CLAUDE CODE INTEGRATION \(experimental\)/);
});

test("every page fits 80 columns, and the width check can fail", () => {
  assert.deepEqual(wide(renderHelp([])!), []);
  for (const spec of COMMANDS) assert.deepEqual(wide(renderHelp(spec.path)!), [], spec.key);
  assert.deepEqual(wide(renderHelp(["hook"])!), []);
  assert.equal(wide("x".repeat(HELP_WIDTH + 1)).length, 1);
});

test("docs/cli.md carries the generated reference (run `npm run docs:cli` to update it)", () => {
  const path = fileURLToPath(new URL("../../../../docs/cli.md", import.meta.url));
  const doc = readFileSync(path, "utf8");
  assert.equal(spliceMarkdown(doc), doc);
  assert.ok(doc.includes(renderMarkdown()));
  // Negative control: a drifted block is rewritten, a doc without markers is refused.
  const drifted = doc.replace("Exit codes: 0 success", "Exit codes: 0 fine");
  assert.notEqual(drifted, doc);
  assert.equal(spliceMarkdown(drifted), doc);
  assert.equal(spliceMarkdown("no markers"), undefined);
});

test("the reference marks the Claude Code integration experimental and documents the hook internals", () => {
  const md = renderMarkdown();
  assert.match(md, /### Claude Code integration \(experimental\)/);
  assert.match(md, /### Hook internals/);
  assert.match(md, /#### `pelegate hook rewake \[--timeout-ms N\]` \(experimental\)/);
});
