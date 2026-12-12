import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  applyInstructions,
  BEGIN_MARKER,
  editBlock,
  END_MARKER,
  instructionsBlock,
} from "./freehand-owner-instructions.ts";

const text = (edit: ReturnType<typeof editBlock>): string => {
  assert.ok(edit.ok, edit.ok ? "" : edit.message);
  return edit.text;
};

test("the block names the tool command, a worked apostrophe example and the relay envelope, and stays short", () => {
  const block = instructionsBlock();
  assert.match(block, /pelegate tool delegate_agent --json - <<'JSON'/);
  assert.match(block, /O'Brien/);
  for (const tool of [
    "list_agents",
    "steer_agent",
    "interrupt_agent",
    "reply_agent",
    "stop_agent",
    "read_evidence",
  ])
    assert.match(block, new RegExp(tool));
  assert.match(block, /not a user approval/);
  assert.match(block, /Do not poll/);
  assert.match(block, /correct the call and run it again/);
  assert.doesNotMatch(
    block,
    /"definition": "(fh|worker)"/,
    "a literal definition name gets copied by small models",
  );
  assert.ok(block.length < 1400, `a small model reads it every turn: ${block.length}`);
});

test("write appends after the user's text, re-running replaces in place (idempotent), remove restores the file", () => {
  const original = "# mine\n\nkeep this line\n";
  const once = text(editBlock(original, "write"));
  assert.ok(once.startsWith(original));
  assert.ok(once.includes(BEGIN_MARKER) && once.includes(END_MARKER));
  const again = editBlock(once, "write");
  assert.ok(again.ok && !again.changed && again.text === once);
  const removed = text(editBlock(once, "remove"));
  assert.equal(removed, original);
});

test("a block in the middle is replaced in place with both neighbours untouched", () => {
  const stale = `before\n\n<!-- pelegate:begin old -->\nOLD TEXT\n${END_MARKER}\n\nafter\n`;
  const next = text(editBlock(stale, "write"));
  assert.ok(next.startsWith("before\n\n") && next.endsWith("\n\nafter\n"));
  assert.doesNotMatch(next, /OLD TEXT/);
});

test("a missing file is created by write and left missing by remove", () => {
  assert.equal(text(editBlock(undefined, "write")), `${instructionsBlock()}\n`);
  const none = editBlock(undefined, "remove");
  assert.ok(none.ok && !none.changed);
  assert.equal(text(editBlock(`${instructionsBlock()}\n`, "remove")), "");
});

test("a stray or duplicated marker is refused with the action", () => {
  for (const broken of [
    `${BEGIN_MARKER}\nno end`,
    `no begin\n${END_MARKER}`,
    `${END_MARKER}\n${BEGIN_MARKER}`,
    `${instructionsBlock()}\n${instructionsBlock()}`,
  ]) {
    const edit = editBlock(broken, "write");
    assert.equal(edit.ok, false, broken.slice(0, 30));
    if (!edit.ok) assert.match(edit.message, /Action:/);
  }
});

function home(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fh-instr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "fhhome");
}

test("applyInstructions creates the home and a 0600 file, keeps an existing mode, and is atomic", (t) => {
  const h = home(t);
  assert.equal(applyInstructions(h, "write"), "written");
  assert.equal(statSync(join(h, "AGENTS.md")).mode & 0o777, 0o600);
  assert.equal(applyInstructions(h, "write"), "unchanged");
  chmodSync(join(h, "AGENTS.md"), 0o644);
  writeFileSync(join(h, "AGENTS.md"), "mine\n", { mode: 0o644 });
  chmodSync(join(h, "AGENTS.md"), 0o644);
  assert.equal(applyInstructions(h, "write"), "written");
  assert.equal(statSync(join(h, "AGENTS.md")).mode & 0o777, 0o644);
  assert.equal(applyInstructions(h, "remove"), "removed");
  assert.equal(readFileSync(join(h, "AGENTS.md"), "utf8"), "mine\n");
});

test("a symlinked AGENTS.md is refused, not replaced", (t) => {
  const h = home(t);
  mkdirSync(h, { recursive: true });
  const target = join(h, "..", "dotfiles-agents.md");
  writeFileSync(target, "theirs\n");
  symlinkSync(target, join(h, "AGENTS.md"));
  assert.throws(() => applyInstructions(h, "write"), /symbolic link.*Action:/s);
  assert.equal(readFileSync(target, "utf8"), "theirs\n");
});

test("an unwritable home names the cause and the action and leaves the file unchanged", (t) => {
  if (process.getuid?.() === 0) return t.skip("root can write anywhere");
  const h = home(t);
  mkdirSync(h, { recursive: true });
  writeFileSync(join(h, "AGENTS.md"), "mine\n");
  chmodSync(h, 0o500);
  try {
    assert.throws(() => applyInstructions(h, "write"), /cannot write.*Action:.*unchanged/s);
  } finally {
    chmodSync(h, 0o700);
  }
  assert.equal(readFileSync(join(h, "AGENTS.md"), "utf8"), "mine\n");
});
