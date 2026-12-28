import assert from "node:assert/strict";
import test from "node:test";
import { resolveSettings, serializeSettings, settingsFromSnapshot } from "./resolve.ts";
import { DEFAULTS, FIELDS, type Settings } from "./schema.ts";

const msgs = (r: { issues: { message: string }[] }) => r.issues.map((i) => i.message).join("\n");

/** A value other than the default for every trace key, consistent with the trace rules. */
const TUNED: Settings["trace"] = {
  enabled: true,
  flushMs: 2000,
  batchMax: 128,
  bufferMax: 4096,
  fileMaxBytes: 524288,
  filesPerProcess: 8,
  totalMaxBytes: 134217728,
  maxAgeMs: 7200000,
  sweepMs: 120000,
  keptMax: 7,
  keepPasses: 3,
  keepMarginMs: 250,
  readMaxBytes: 2097152,
  retryMs: 2000,
  bootToleranceMs: 1000,
};

test("trace is off by default and no trace key can be set by a project", () => {
  assert.equal(DEFAULTS.trace.enabled, false);
  assert.deepEqual(
    FIELDS.filter((f) => f.section === "trace" && f.projectOverridable).map((f) => f.key),
    [],
  );
  const r = resolveSettings({}, { trace: TUNED }, true);
  assert.deepEqual(r.settings.trace, DEFAULTS.trace);
  assert.equal(r.issues.length, Object.keys(DEFAULTS.trace).length);
  assert.match(msgs(r), /"trace\.enabled" ignored because it is not project-overridable/);
});

test("the owner's trace settings reach a child through the snapshot", () => {
  const owner = resolveSettings({ trace: TUNED }, undefined, false);
  assert.deepEqual(owner.issues, []);
  assert.deepEqual(owner.settings.trace, TUNED);
  for (const [name, value] of Object.entries(TUNED)) {
    assert.notEqual(value, DEFAULTS.trace[name as keyof Settings["trace"]], name);
  }
  const child = settingsFromSnapshot(JSON.parse(JSON.stringify(serializeSettings(owner.settings))));
  assert.deepEqual(child.issues, []);
  assert.deepEqual(child.settings.trace, TUNED);
});

test("each broken trace rule is reported and reset, and its boundary is accepted", () => {
  const cases: [string, Record<string, number>, RegExp, Record<string, number>][] = [
    [
      "trace.batchMax",
      { batchMax: 200, bufferMax: 199 },
      /must be at most "trace\.bufferMax" = 199/,
      { batchMax: 200, bufferMax: 200 },
    ],
    [
      "trace.fileMaxBytes",
      { fileMaxBytes: 524288, readMaxBytes: 786431 },
      /\(plus 262144 reserved\) must be at most "trace\.readMaxBytes" = 786431/,
      { fileMaxBytes: 524288, readMaxBytes: 786432 },
    ],
    [
      "trace.fileMaxBytes",
      { filesPerProcess: 5, totalMaxBytes: 1310719 },
      /times "trace\.filesPerProcess" = 5 must be at most "trace\.totalMaxBytes" = 1310719/,
      { filesPerProcess: 5, totalMaxBytes: 1310720 },
    ],
    [
      "trace.sweepMs",
      { sweepMs: 3600000, maxAgeMs: 3600000 },
      /must be less than "trace\.maxAgeMs" = 3600000/,
      { sweepMs: 3599999, maxAgeMs: 3600000 },
    ],
  ];
  for (const [key, broken, message, fine] of cases) {
    const r = resolveSettings({ trace: broken }, undefined, false);
    assert.equal(r.issues.length, 1, msgs(r));
    assert.equal(r.issues[0]!.key, key);
    assert.match(r.issues[0]!.message, message);
    assert.match(r.issues[0]!.message, /Change a value in/);
    assert.deepEqual(r.settings, DEFAULTS, key);
    assert.deepEqual(resolveSettings({ trace: fine }, undefined, false).issues, [], key);
  }
});

test("a file count too large for the total is reset although both sizes are defaults", () => {
  const r = resolveSettings(
    { trace: { filesPerProcess: 64, totalMaxBytes: 1048576 } },
    undefined,
    false,
  );
  assert.deepEqual(r.settings, DEFAULTS);
  const onlyCount = resolveSettings(
    { trace: { fileMaxBytes: 16777216, readMaxBytes: 33554432, filesPerProcess: 64 } },
    undefined,
    false,
  );
  assert.equal(onlyCount.settings.trace.filesPerProcess, DEFAULTS.trace.filesPerProcess);
  assert.equal(onlyCount.issues.length, 1, msgs(onlyCount));
});
