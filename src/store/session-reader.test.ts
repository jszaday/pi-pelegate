// Behavior oracles ported from pi-herdsman's transcript reading (agent-controller.ts
// readPersistedTranscript and its tests), over synthetic pi session JSONL files.

import assert from "node:assert/strict";
import {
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
import { afterEach, beforeEach, test } from "node:test";
import { settingsWith, uuid } from "../../test/support/store-fixtures.ts";
import type { Settings } from "../settings/schema.ts";
import {
  CONTEXT_RETIRED_ENTRY,
  FileSessionReader,
  SESSION_FORMAT_VERSION,
} from "./session-reader.ts";

let agentDir: string;
beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pelegate-sessions-"));
});
afterEach(() => rmSync(agentDir, { recursive: true, force: true }));

const SID = uuid(42);
const reader = (settings: Settings = settingsWith()) =>
  new FileSessionReader({ agentDir, settings: () => settings });

const header = (id = SID, extra: Record<string, unknown> = {}) => ({
  type: "session",
  version: SESSION_FORMAT_VERSION,
  id,
  timestamp: "2026-01-02T03:04:05.000Z",
  cwd: "/work/project",
  ...extra,
});
let counter = 0;
const message = (
  role: string,
  content: unknown,
  extra: Record<string, unknown> = {},
  parentId?: string,
) => ({
  type: "message",
  id: `e${++counter}`,
  parentId: parentId ?? (counter > 1 ? `e${counter - 1}` : null),
  timestamp: "2026-01-02T03:04:06.000Z",
  message: { role, content, ...extra },
});

function writeSession(entries: unknown[], id = SID, dir = "--work-project--"): string {
  counter = 0;
  const folder = join(agentDir, "sessions", dir);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `2026-01-02T03-04-05-000Z_${id}.jsonl`);
  writeFileSync(
    path,
    entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + "\n",
  );
  return path;
}

test("locate by exact path and by session id returns header facts", async () => {
  const path = writeSession([header()]);
  const byPath = await reader().locate({ path });
  const byId = await reader().locate({ sessionId: SID });
  assert.deepEqual(byId, byPath);
  assert.equal(byPath?.sessionId, SID);
  assert.equal(byPath?.cwd, "/work/project");
  assert.equal(byPath?.createdAt, Date.parse("2026-01-02T03:04:05.000Z"));
  assert.equal(byPath?.retired, false);
  assert.equal(byPath?.path.endsWith(`_${SID}.jsonl`), true);
});

test("locate resolves a symlinked path to its realpath", async () => {
  const path = writeSession([header()]);
  symlinkSync(path, join(agentDir, "link.jsonl"));
  const info = await reader().locate({ path: join(agentDir, "link.jsonl") });
  assert.equal(info?.path, (await reader().locate({ path }))?.path);
});

test("locate is undefined for a missing path, an unknown id or a malformed id", async () => {
  writeSession([header()]);
  assert.equal(await reader().locate({ path: join(agentDir, "nope.jsonl") }), undefined);
  assert.equal(await reader().locate({ sessionId: uuid(7) }), undefined);
  assert.equal(await reader().locate({ sessionId: "../../x" }), undefined);
  assert.equal(
    await reader().locate({ sessionId: SID.slice(0, 8) }),
    undefined,
    "prefixes are not allowed",
  );
  // No sessions directory at all.
  assert.equal(
    await new FileSessionReader({
      agentDir: join(agentDir, "empty"),
      settings: () => settingsWith(),
    }).locate({ sessionId: SID }),
    undefined,
  );
});

test("locate finds the session under any cwd directory", async () => {
  writeSession([header(uuid(1))], uuid(1), "--a--");
  writeSession([header(SID)], SID, "--b--");
  assert.equal((await reader().locate({ sessionId: SID }))?.sessionId, SID);
});

test("a file without a current session header is refused with cause and action", async () => {
  for (const [name, entries] of Object.entries({
    empty: [],
    noHeader: [message("user", "hi")],
    oldVersion: [header(SID, { version: 2 })],
    noCwd: [header(SID, { cwd: "" })],
    twoHeaders: [header(), header()],
  })) {
    const path = writeSession(entries as unknown[], SID, `--${name}--`);
    await assert.rejects(reader().locate({ path }), /session header|second session header/, name);
    await assert.rejects(reader().read(path), /fresh agent/, name);
  }
});

test("read of a missing file explains and names the file", async () => {
  await assert.rejects(
    reader().read(join(agentDir, "gone.jsonl")),
    /gone\.jsonl is unavailable.*not saved a session/,
  );
});

test("retired is true only for a retirement entry naming this session", async () => {
  const retired = writeSession([
    header(),
    { type: "custom", customType: CONTEXT_RETIRED_ENTRY, data: { sessionId: SID } },
  ]);
  assert.equal((await reader().locate({ path: retired }))?.retired, true);
  const other = writeSession(
    [
      header(uuid(9)),
      { type: "custom", customType: CONTEXT_RETIRED_ENTRY, data: { sessionId: SID } },
      { type: "custom", customType: "something-else", data: { sessionId: uuid(9) } },
    ],
    uuid(9),
  );
  assert.equal((await reader().locate({ path: other }))?.retired, false);
});

test("read projects user, assistant, tool call and tool result entries in order", async () => {
  const path = writeSession([
    header(),
    message("user", "do the thing"),
    message("assistant", [
      { type: "text", text: "on it" },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
    ]),
    message("toolResult", [{ type: "text", text: "file body" }], {
      toolName: "read",
      isError: false,
    }),
    message("toolResult", "boom", { toolName: "bash", isError: true }),
    message("assistant", [{ type: "text", text: "  done  " }]),
  ]);
  const transcript = await reader().read(path);
  assert.equal(transcript.truncated, false);
  assert.deepEqual(
    transcript.entries.map(({ role, text, toolName }) => ({ role, text, toolName })),
    [
      { role: "user", text: "do the thing", toolName: undefined },
      { role: "assistant", text: "on it", toolName: undefined },
      { role: "tool", text: '{"path":"a.ts"}', toolName: "read" },
      { role: "tool", text: "file body", toolName: "read" },
      { role: "tool", text: "[error] boom", toolName: "bash" },
      { role: "assistant", text: "done", toolName: undefined },
    ],
  );
  assert.equal(transcript.entries[0]!.at, Date.parse("2026-01-02T03:04:06.000Z"));
  assert.equal(transcript.session.sessionId, SID);
});

test("summaries and custom messages appear as custom entries; empty ones are skipped", async () => {
  const path = writeSession([
    header(),
    { type: "compaction", id: "c", parentId: null, summary: "earlier work" },
    { type: "custom_message", id: "m", parentId: "c", content: "note to self" },
    { type: "branch_summary", id: "b", parentId: "m", summary: "  " },
    { type: "model_change", id: "x", parentId: "b" },
  ]);
  const { entries } = await reader().read(path);
  assert.deepEqual(
    entries.map((e) => [e.role, e.text]),
    [
      ["custom", "compaction summary:\nearlier work"],
      ["custom", "note to self"],
    ],
  );
});

test("only the current branch is read when the session forked", async () => {
  const path = writeSession([
    header(),
    { type: "message", id: "a", parentId: null, message: { role: "user", content: "root" } },
    {
      type: "message",
      id: "b",
      parentId: "a",
      message: { role: "assistant", content: [{ type: "text", text: "abandoned" }] },
    },
    {
      type: "message",
      id: "c",
      parentId: "a",
      message: { role: "assistant", content: [{ type: "text", text: "chosen" }] },
    },
  ]);
  const { entries } = await reader().read(path);
  assert.deepEqual(
    entries.map((e) => e.text),
    ["root", "chosen"],
  );
});

test("malformed lines are skipped like pi's own loader", async () => {
  const path = writeSession([header(), "{broken", "", message("user", "kept")]);
  assert.deepEqual(
    (await reader().read(path)).entries.map((e) => e.text),
    ["kept"],
  );
});

test("a long tool result keeps its head and tail within transcript.toolResultMaxBytes", async () => {
  const limit = 256;
  const settings = settingsWith({ transcript: { toolResultMaxBytes: limit } });
  const body = "HEAD" + "é".repeat(2000) + "TAIL";
  const path = writeSession([header(), message("toolResult", body, { toolName: "bash" })]);
  const transcript = await reader(settings).read(path);
  const text = transcript.entries[0]!.text;
  assert.equal(transcript.truncated, true);
  assert.ok(Buffer.byteLength(text) <= limit);
  assert.match(text, /^HEAD/);
  assert.match(text, /TAIL$/);
  assert.match(text, /middle of tool result omitted/);
  assert.ok(!text.includes("�"));
  // Negative control: a result within the limit is untouched and not flagged.
  const small = writeSession(
    [header(uuid(5)), message("toolResult", "short", { toolName: "bash" })],
    uuid(5),
  );
  const ok = await reader(settings).read(small);
  assert.deepEqual([ok.entries[0]!.text, ok.truncated], ["short", false]);
});

test("transcript.maxBytes keeps the newest entries and says so", async () => {
  const settings = settingsWith({ transcript: { maxBytes: 1024 } });
  const entries = Array.from({ length: 40 }, (_, i) =>
    message("user", `message ${i} ${"x".repeat(100)}`),
  );
  const path = writeSession([header(), ...entries]);
  const transcript = await reader(settings).read(path);
  assert.equal(transcript.truncated, true);
  assert.ok(transcript.entries.reduce((n, e) => n + Buffer.byteLength(e.text), 0) <= 1024);
  assert.ok(transcript.entries.at(-1)!.text.startsWith("message 39"));
  assert.ok(!transcript.entries.some((e) => e.text.startsWith("message 0 ")));
  // Negative control: a short transcript is whole and unflagged.
  const short = writeSession([header(uuid(6)), message("user", "hi")], uuid(6));
  const whole = await reader(settings).read(short);
  assert.deepEqual([whole.entries.length, whole.truncated], [1, false]);
});

test("one entry larger than transcript.maxBytes is cut from its head on a character edge", async () => {
  const settings = settingsWith({ transcript: { maxBytes: 1024 } });
  const path = writeSession([
    header(),
    message("assistant", [{ type: "text", text: "é".repeat(3000) + "END" }]),
  ]);
  const transcript = await reader(settings).read(path);
  assert.equal(transcript.truncated, true);
  assert.equal(transcript.entries.length, 1);
  assert.ok(Buffer.byteLength(transcript.entries[0]!.text) <= 1024);
  assert.ok(transcript.entries[0]!.text.endsWith("END"));
  assert.ok(!transcript.entries[0]!.text.includes("�"));
});

test("a session file over transcript.sessionFileMaxBytes reads only its tail and says so", async () => {
  const settings = settingsWith({ transcript: { sessionFileMaxBytes: 2048 } });
  const entries = Array.from({ length: 40 }, (_, i) =>
    message("user", `message ${i} ${"x".repeat(100)}`),
  );
  const path = writeSession([header(), ...entries]);
  const transcript = await reader(settings).read(path);
  assert.equal(transcript.session.sessionId, SID);
  assert.equal(transcript.truncated, true);
  assert.ok(transcript.entries.at(-1)!.text.startsWith("message 39"));
  assert.ok(!transcript.entries.some((e) => e.text.startsWith("message 0 ")));
  // Negative control: a file under the limit is read whole and not flagged.
  const small = writeSession([header(uuid(7)), message("user", "hi")], uuid(7));
  const whole = await reader(settings).read(small);
  assert.deepEqual([whole.entries.map((e) => e.text), whole.truncated], [["hi"], false]);
});

test("the partial first line of a session file window is dropped, not read as an entry", async () => {
  const path = writeSession([
    header(),
    message("user", `${"x".repeat(200)}CUTLINE`),
    message("user", "after"),
  ]);
  const text = readFileSync(path, "utf8");
  // Start the window 10 bytes before the marker, inside the line that contains it.
  const cutAt = text.indexOf("CUTLINE") - 10;
  const settings = settingsWith({
    transcript: { sessionFileMaxBytes: statSync(path).size - cutAt },
  });
  const transcript = await reader(settings).read(path);
  assert.equal(transcript.truncated, true);
  assert.deepEqual(
    transcript.entries.map((e) => e.text),
    ["after"],
    "the cut line must not appear, whole or partial",
  );
});

test("an aborted signal stops locate and read", async () => {
  const path = writeSession([header()]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(reader().locate({ path }, controller.signal), /abort/i);
  await assert.rejects(reader().read(path, controller.signal), /abort/i);
});
