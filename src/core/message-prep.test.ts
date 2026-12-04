import assert from "node:assert/strict";
import test from "node:test";
import type { Attachment } from "../ports/records.ts";
import { DEFAULTS } from "../settings/schema.ts";
import {
  escapeMessageName,
  FILE_HANDOFF_GUIDANCE,
  makeMarker,
  prepareMessage,
  renderMessageFile,
  summarizeAttachments,
  type MessageFile,
  type PrepareOptions,
} from "./message-prep.ts";

const options: PrepareOptions = {
  limitBytes: DEFAULTS.mailbox.protocolLimitBytes,
  inlineLimitBytes: DEFAULTS.mailbox.inlineAttachmentLimitBytes,
};
const file = (name: string, content?: string): MessageFile => ({
  name,
  bytes: content === undefined ? 10 : new TextEncoder().encode(content).length,
  ...(content !== undefined ? { content } : {}),
});
const ok = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return (r as { ok: true; value: T }).value;
};

test("a message without files is unchanged, with no heading (oracle: herdsman core.test.ts)", () => {
  assert.deepEqual(ok(prepareMessage("Steer", "hello", [], options)), {
    text: "hello",
    attachments: [],
  });
});

test("embeds readable files and puts the heading last by default, first on request", () => {
  const files = [file("/w/a.txt", "alpha")];
  const filesFirst = ok(prepareMessage("Task", "do it", files, options));
  assert.equal(filesFirst.text, '<file name="/w/a.txt" bytes="5">\nalpha\n</file>\n\nTask:\ndo it');
  assert.deepEqual(filesFirst.attachments, [{ name: "/w/a.txt", inline: true, text: "alpha" }]);
  const textFirst = ok(
    prepareMessage("Task", "do it", files, { ...options, fileOrder: "textFirst" }),
  );
  assert.ok(textFirst.text.startsWith("Task:\ndo it\n\n<file"));
});

test("files without content stay references", () => {
  const prepared = ok(prepareMessage("Task", "t", [file("result:scout#1")], options));
  assert.equal(prepared.text, '<file name="result:scout#1" bytes="10" />\n\nTask:\nt');
  assert.deepEqual(prepared.attachments, [{ name: "result:scout#1", inline: false }]);
});

test("never embeds part of a file: a file that does not fit stays a reference", () => {
  const big = "x".repeat(400);
  const small = "y".repeat(20);
  const tight = { ...options, limitBytes: 450 };
  const prepared = ok(prepareMessage("Task", "t", [file("/a", big), file("/b", small)], tight));
  assert.deepEqual(
    prepared.attachments.map((a) => a.inline),
    [false, true],
    "the first is skipped, the later one that fits is still embedded",
  );
  assert.ok(!prepared.text.includes("x".repeat(10)));
  // Negative control: with room, the same file is embedded.
  const roomy = ok(prepareMessage("Task", "t", [file("/a", big)], options));
  assert.equal(roomy.attachments[0]?.inline, true);
});

test("a file over the per-file limit is a reference even when the message has room", () => {
  const prepared = ok(
    prepareMessage("Task", "t", [file("/a", "x".repeat(50))], { ...options, inlineLimitBytes: 10 }),
  );
  assert.equal(prepared.attachments[0]?.inline, false);
});

test("requireInline fails with too_large and names the file and the action", () => {
  const r = prepareMessage("Question", "q", [file("/a", "x".repeat(50))], {
    ...options,
    inlineLimitBytes: 10,
    requireInline: true,
  });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.error.code, "too_large");
  assert.match(r.error.message, /\/a cannot be embedded.*per-file limit is 10/);
  assert.match(r.error.action, /smaller UTF-8 text file|raise the mailbox limits/);
  const binary = prepareMessage("Question", "q", [file("/bin")], {
    ...options,
    requireInline: true,
  });
  assert.equal(binary.ok, false);
  if (!binary.ok) assert.match(binary.error.message, /not readable UTF-8 text/);
});

test("a message over the limit is refused with the sizes and an action", () => {
  for (const files of [[], [file("/a", "x")]]) {
    const r = prepareMessage("Task", "x".repeat(100), files, { ...options, limitBytes: 50 });
    assert.equal(r.ok, false);
    if (r.ok) continue;
    assert.equal(r.error.code, "too_large");
    assert.match(r.error.message, /limit is 50 bytes/);
    assert.equal(r.error.detail?.capacity, true);
    assert.match(r.error.action, /raise the mailbox limits/);
  }
});

test("empty or whitespace messages are rejected before anything else, for every heading", () => {
  for (const heading of ["Task", "Steer", "Reply", "Question"] as const) {
    const r = prepareMessage(heading, " \n", [file("/a", "x")], options);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.error.code, "invalid_request");
      assert.match(r.error.message, /empty/);
    }
  }
});

test("the measure option decides what counts as fitting (serialized size)", () => {
  const doubled = { ...options, limitBytes: 100, measure: (t: string) => t.length * 2 };
  assert.equal(prepareMessage("Task", "x".repeat(60), [], doubled).ok, false);
  assert.equal(prepareMessage("Task", "x".repeat(40), [], doubled).ok, true);
});

test("markers replace embedded content in transport text only", () => {
  const prepared = ok(
    prepareMessage("Task", "t", [file("/a", "secret body")], {
      ...options,
      markerFor: (i) => makeMarker(`id-${i}`),
    }),
  );
  assert.ok(prepared.text.includes("secret body"));
  assert.ok(prepared.transportText?.includes("pelegate-attachment-id-0"));
  assert.ok(!prepared.transportText?.includes("secret body"));
  assert.equal(prepared.attachments[0]?.marker, "pelegate-attachment-id-0");
  assert.equal(
    ok(prepareMessage("Task", "t", [file("/a", "b")], options)).transportText,
    undefined,
  );
});

test("names are escaped so a path cannot forge message structure", () => {
  assert.equal(escapeMessageName('a"b<c>&d\n\u007f'), "a&quot;b&lt;c&gt;&amp;d&#xa;&#x7f;");
  assert.equal(
    renderMessageFile({ name: '/x" /><file name="y', bytes: 1, label: "l<" }),
    '<file name="/x&quot; /&gt;&lt;file name=&quot;y" label="l&lt;" bytes="1" />',
  );
});

test("summarizeAttachments describes each attachment type", () => {
  const sha256 = "a".repeat(64);
  const attachments: Attachment[] = [
    { type: "file", evidenceId: "ev1", name: "n.md", sha256, bytes: 12 },
    { type: "inline", name: "p.txt", sha256, content: "é" },
    { type: "result", binding: { ref: "result:scout#3", canonicalRef: "c" } },
  ];
  assert.deepEqual(summarizeAttachments(attachments), [
    "n.md (12 bytes, evidence ev1)",
    "p.txt (inline, 2 bytes)",
    "result:scout#3",
  ]);
  assert.deepEqual(summarizeAttachments(undefined), []);
});

test("file handoff guidance is stripped of project and supervisor wording", () => {
  assert.match(FILE_HANDOFF_GUIDANCE, /result refs/);
  assert.doesNotMatch(FILE_HANDOFF_GUIDANCE, /required evidence|herdsman|supervisor/i);
});
