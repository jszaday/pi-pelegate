import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld } from "../../../test/support/service-harness.ts";
import { addAgent, writeResult } from "../../../test/support/messaging-world.ts";
import { settingsWith } from "../../../test/support/store-fixtures.ts";
import {
  prepareAttachments,
  resolveFilePath,
  type AttachmentOptions,
  type PreparedMessage,
} from "./attachments.ts";
import type { Outcome } from "../../ports/services.ts";

const OWNER: AttachmentOptions = { results: "scope", embedded: "inline", abort: "fail" };
const REQUEST: AttachmentOptions = { results: "session", embedded: "reference", abort: "throw" };

function build(t: { after(fn: () => unknown): void }, patch?: Parameters<typeof settingsWith>[0]) {
  const w = serviceWorld({ settings: settingsWith(patch) });
  t.after(w.cleanup);
  const deps = { ...w.deps, store: w.store, evidence: w.evidence };
  const run = (
    options: AttachmentOptions,
    files: string[],
    text = "go",
    signal?: AbortSignal,
  ): Promise<Outcome<PreparedMessage>> =>
    prepareAttachments(deps, options, "Task", text, files, w.dir, signal);
  return { w, run };
}

const value = <T>(out: Outcome<T>): T => {
  assert.ok(out.ok, out.ok ? "" : out.error.message);
  return out.value;
};

test("resolveFilePath keeps absolute paths and joins relative ones to cwd", () => {
  assert.equal(resolveFilePath("/work/", "a.txt"), "/work/a.txt");
  assert.equal(resolveFilePath("/work", "/etc/a.txt"), "/etc/a.txt");
});

test("embedded option: the same small file is `inline` for owner messages, `file` for request files", async (t) => {
  const { w, run } = build(t);
  const file = join(w.dir, "notes.txt");
  writeFileSync(file, "line one\n");
  const owner = value(await run(OWNER, [file]));
  const request = value(await run(REQUEST, [file]));
  assert.equal(owner.attachments[0]!.type, "inline");
  assert.equal(request.attachments[0]!.type, "file");
  // Both embed the content in the text.
  assert.match(owner.text, /line one/);
  assert.match(request.text, /line one/);
});

test("a file over the inline limit is a snapshot reference under either option", async (t) => {
  const { w, run } = build(t, { mailbox: { inlineAttachmentLimitBytes: 1024 } });
  const file = join(w.dir, "big.txt");
  writeFileSync(file, "x".repeat(2000));
  for (const options of [OWNER, REQUEST]) {
    const out = value(await run(options, [file]));
    assert.equal(out.attachments[0]!.type, "file");
    assert.doesNotMatch(out.text, /xxxx/);
  }
});

test("results option: scope accepts another session's agent, session refuses it as invalid_request", async (t) => {
  const { w, run } = build(t);
  const foreign = await addAgent(w, "theirs", { state: { ownerSessionId: "other-owner" } });
  const stored = await writeResult(w, foreign, { text: "secret" });
  const ref = `result:theirs#${stored.seq}`;
  const scoped = value(await run(OWNER, [ref]));
  const attachment = scoped.attachments[0]!;
  assert.ok(attachment.type === "result");
  assert.equal(attachment.binding.canonicalRef, `${w.identity.scopeId}/theirs#${stored.seq}`);
  const refused = await run(REQUEST, [ref]);
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "invalid_request");
  assert.match(refused.error.message, /not a result of an agent this session started/);
});

test("results option: this session's own result attaches under `session`; unknown refs differ by code", async (t) => {
  const { w, run } = build(t);
  const mine = await addAgent(w, "mine");
  const stored = await writeResult(w, mine, { text: "answer" });
  const out = value(await run(REQUEST, [`result:mine#${stored.seq}`]));
  assert.equal(out.attachments[0]!.type, "result");
  assert.match(out.text, /answer/);
  const scoped = await run(OWNER, ["result:ghost#4"]);
  assert.ok(!scoped.ok);
  assert.equal(scoped.error.code, "not_found");
  const session = await run(REQUEST, ["result:ghost#4"]);
  assert.ok(!session.ok);
  assert.equal(session.error.code, "invalid_request");
});

test("abort option: a pre-aborted signal is an `aborted` failure under fail and a throw under throw", async (t) => {
  const { w, run } = build(t);
  const file = join(w.dir, "a.txt");
  writeFileSync(file, "a");
  const controller = new AbortController();
  controller.abort();
  const failed = await run(OWNER, [file], "go", controller.signal);
  assert.ok(!failed.ok);
  assert.equal(failed.error.code, "aborted");
  await assert.rejects(() => run(REQUEST, [file], "go", controller.signal));
});

test("blank entries are skipped, a repeated file is attached once with a warning, a repeated ref silently", async (t) => {
  const { w, run } = build(t);
  const file = join(w.dir, "a.txt");
  writeFileSync(file, "a");
  const mine = await addAgent(w, "mine");
  const stored = await writeResult(w, mine, { text: "answer" });
  const ref = `result:mine#${stored.seq}`;
  const out = value(await run(OWNER, ["  ", file, file, ref, ref]));
  assert.equal(out.attachments.length, 2);
  assert.deepEqual(out.warnings, [`${file} was listed twice and attached once.`]);
});

test("failures name the file and the action: unreadable is invalid_request, over the snapshot limit is too_large", async (t) => {
  const { w, run } = build(t, { evidence: { snapshotMaxBytes: 4096 } });
  const huge = join(w.dir, "huge.txt");
  writeFileSync(huge, "y".repeat(5000));
  const missing = join(w.dir, "absent.txt");
  for (const options of [OWNER, REQUEST]) {
    const absent = await run(options, [missing]);
    assert.ok(!absent.ok);
    assert.equal(absent.error.code, "invalid_request");
    assert.ok(absent.error.message.includes(missing));
    assert.match(absent.error.action, /UTF-8 text file/);
    const big = await run(options, [huge]);
    assert.ok(!big.ok);
    assert.equal(big.error.code, "too_large");
    assert.match(big.error.action, /snapshotMaxBytes/);
  }
});
