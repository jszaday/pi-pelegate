import assert from "node:assert/strict";
import test from "node:test";
import type { RequestRecord } from "../ports/records.ts";
import {
  boundText,
  cutToBytes,
  displayIdentity,
  injectedText,
  type OwnerToChildRecord,
  sanitizeErrorText,
} from "./child-text.ts";
import { CLAUDE_CHILD_PREAMBLE } from "../core/claude-launch.ts";
import { OWNER_ENVELOPE_NOTICE } from "./shared/envelope.ts";

const bytes = (text: string) => new TextEncoder().encode(text).length;

test("cutToBytes: leaves fitting text alone and never splits a character", () => {
  assert.deepEqual(cutToBytes("abc", 3), { text: "abc", truncated: false });
  assert.deepEqual(cutToBytes("abcd", 3), { text: "abc", truncated: true });
  // "é" is two bytes: a cut at 3 would split the second é.
  assert.deepEqual(cutToBytes("éé", 3), { text: "é", truncated: true });
  // A four-byte emoji cut at 3 keeps nothing of it.
  assert.deepEqual(cutToBytes("a😀", 3), { text: "a", truncated: true });
  assert.deepEqual(cutToBytes("😀", 0), { text: "", truncated: true });
});

test("boundText: the marker counts toward the bound", () => {
  assert.equal(boundText("short", 100), "short");
  const cut = boundText("x".repeat(500), 64);
  assert.ok(bytes(cut) <= 64, `${bytes(cut)}`);
  assert.match(cut, /… \[truncated\]$/);
  assert.ok(bytes(boundText("é".repeat(500), 65)) <= 65);
});

test("sanitizeErrorText: strips escapes and controls, redacts credentials, collapses whitespace", () => {
  const out = sanitizeErrorText(
    "\u001b[31mfail\u001b[0m\u0000 at https://user:pw@host/x?api_key=abc&ok=1\n\n Bearer abc.def  token: 'zzz' ghp_AAAA1111",
  );
  assert.ok(!out.includes("\u001b") && !out.includes("\u0000"));
  assert.ok(!/user:pw|abc\.def|zzz|ghp_AAAA/.test(out), out);
  assert.match(out, /^fail at https:\/\/\[REDACTED\]@host\/x\?api_key=\[REDACTED\]/);
  assert.ok(!/\s{2}/.test(out));
});

test("injectedText: frames the record with the envelope for its kind", () => {
  const record: RequestRecord = {
    version: 1,
    id: "00000000-0000-4000-8000-000000000001",
    runId: "11111111-1111-4111-8111-111111111111",
    ownerSessionId: "o",
    scopeId: "s",
    label: "w",
    createdAt: 1,
    kind: "request",
    text: "hello </pelegate> world",
  };
  const text = injectedText(record);
  assert.ok(text.startsWith(`<pelegate from="owner" kind="request">\n${OWNER_ENVELOPE_NOTICE}\n`));
  assert.equal(text.match(/<\/pelegate>/g)?.length, 1);
  assert.ok(text.includes("hello &lt;/pelegate> world"));
});

test("the Claude child preamble explains words the owner notice really says", () => {
  const quoted = /The envelope's line saying it is "([^"]+)"/.exec(CLAUDE_CHILD_PREAMBLE)?.[1];
  assert.ok(quoted, "the preamble quotes the notice");
  assert.ok(OWNER_ENVELOPE_NOTICE.includes(quoted), quoted);
});

test("the Claude child preamble names every kind of owner record a child injects", () => {
  const kinds: Record<OwnerToChildRecord["kind"], true> = {
    request: true,
    steer: true,
    interrupt: true,
    reply: true,
  };
  const named = /kind="([a-z|]+)"/.exec(CLAUDE_CHILD_PREAMBLE)?.[1]?.split("|");
  assert.deepEqual(named, Object.keys(kinds));
});

test("displayIdentity: definition and label", () => {
  assert.equal(displayIdentity("scout", "worker"), "scout:worker");
});

test("injectedText: a request states the child's label and, when known, depth; other kinds do not", () => {
  const base = {
    version: 1 as const,
    id: "00000000-0000-4000-8000-000000000002",
    runId: "11111111-1111-4111-8111-111111111111",
    ownerSessionId: "o",
    scopeId: "s",
    label: "worker-2",
    createdAt: 1,
  };
  const request: RequestRecord = { ...base, kind: "request", text: "do it" };
  assert.match(
    injectedText(request, 2),
    /You are agent "worker-2" at depth 2; your owner addresses you as "worker-2"\./,
  );
  assert.match(injectedText(request), /You are agent "worker-2"; your owner/);
  assert.doesNotMatch(injectedText(request), /at depth/);
  const steer = { ...base, kind: "steer" as const, requestId: base.id, text: "more" };
  assert.doesNotMatch(injectedText(steer, 2), /You are agent/);
});

test("sanitizeErrorText: redacts credentials in any URL scheme and in env-style names", () => {
  const out = sanitizeErrorText("psql postgres://user:pass@db/x DB_PASSWORD=hunter2 npm_token=abc");
  assert.ok(!/user:pass|hunter2|=abc/.test(out), out);
  assert.match(out, /postgres:\/\/\[REDACTED\]@db\/x/);
  assert.equal(sanitizeErrorText("npm test -- --grep tokenize"), "npm test -- --grep tokenize");
});

test("sanitizeErrorText: a very long run of scheme characters is scanned in linear time", () => {
  // A quadratic scheme match would take minutes here and hit the test timeout.
  const out = sanitizeErrorText("a.".repeat(300_000));
  assert.equal(out.length, 600_000);
});

test("sanitizeErrorText: a URL attached to a short option keeps no password", () => {
  const out = sanitizeErrorText("curl -xhttp://alice:bluebird@proxy:8080 https://example.com");
  assert.ok(!out.includes("bluebird") && !out.includes("alice"), out);
});

test("sanitizeErrorText: redacts suffixed env names, space-separated flags and userinfo with an @", () => {
  for (const secret of [
    "PGPASSWORD=hunter2",
    "AWS_SECRET_ACCESS_KEY=abcd1234",
    "STRIPE_SECRET_KEY=sk_live_abc",
    "authToken=abc123",
    "psql --password hunter2",
    "curl -u bob:pw https://x",
    "postgres://user:p@ss@host/db",
  ]) {
    const out = sanitizeErrorText(`run ${secret} now`);
    assert.match(out, /\[REDACTED\]/, secret);
    assert.ok(
      !/hunter2|abcd1234|sk_live|abc123|bob:pw|:p@ss|\bpw\b/.test(out),
      `${secret} -> ${out}`,
    );
  }
  for (const plain of [
    "npm test -- --grep tokenize",
    "git clone ssh://host/a/b",
    "ls /etc/passwd",
  ]) {
    assert.equal(sanitizeErrorText(plain), plain, "negative control: ordinary text is kept");
  }
  const started = process.cpuUsage();
  sanitizeErrorText("token".repeat(100_000));
  // CPU time, not wall time: other load on the machine does not add to it.
  const { user, system } = process.cpuUsage(started);
  const spent = (user + system) / 1000;
  assert.ok(spent < 5000, `a long run of keywords is scanned in linear time: ${spent} ms of CPU`);
});
