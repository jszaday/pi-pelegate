import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderSettingsDoc } from "./doc.ts";
import { formatSettings } from "./format.ts";
import { resolveSettings, serializeSettings, settingsFromSnapshot } from "./resolve.ts";
import {
  APPROVAL_RECORD_RESERVE_BYTES,
  CONSTRAINTS,
  constraintNeed,
  DEFAULTS,
  FIELDS,
  FIELD_BY_KEY,
  SettingsSchema,
} from "./schema.ts";
import { fileReaders, loadSettings, piSettingsPaths } from "./sources.ts";

const asRaw = (key: string, value: unknown) => {
  const [section, name] = key.split(".") as [string, string];
  return { [section]: { [name]: value } };
};
const msgs = (r: { issues: { message: string }[] }) => r.issues.map((i) => i.message).join("\n");

test("defaults: empty input resolves to DEFAULTS, every source is default, no issues", () => {
  const r = resolveSettings({}, undefined, false);
  assert.deepEqual(r.settings, DEFAULTS);
  assert.deepEqual(r.issues, []);
  assert.ok([...r.sources.values()].every((s) => s === "default"));
  assert.equal(r.sources.size, FIELDS.length);
});

test("every default satisfies its own schema and bounds, and all constraints", () => {
  for (const f of FIELDS) {
    assert.ok(FIELD_BY_KEY.has(f.key));
    const { minimum, maximum } = f.schema;
    if (typeof f.default === "number") {
      assert.ok(f.default >= minimum! && f.default <= maximum!, f.key);
      assert.ok(
        f.schema.unit && /Unit:/.test(f.schema.description ?? ""),
        `${f.key} names its unit`,
      );
    }
  }
  const d = DEFAULTS as unknown as Record<string, Record<string, number>>;
  const get = (k: string) => d[k.split(".")[0]!]![k.split(".")[1]!]!;
  for (const c of CONSTRAINTS) {
    assert.ok(
      [c.lesser, c.greater].every((k) => FIELD_BY_KEY.has(k)),
      `${c.lesser}/${c.greater} exist`,
    );
    const need = constraintNeed(c, get);
    assert.ok(c.strict ? need < get(c.greater) : need <= get(c.greater));
  }
  for (const schema of [SettingsSchema, ...Object.values(SettingsSchema.properties)]) {
    assert.equal((schema as { additionalProperties?: unknown }).additionalProperties, false);
  }
});

test("each numeric bound is rejected on both sides, falls back to default and names key, value, bound", () => {
  for (const f of FIELDS) {
    const { minimum, maximum } = f.schema;
    if (typeof f.default !== "number") continue;
    for (const bad of [minimum! - 1, maximum! + 1, 1.5]) {
      const r = resolveSettings(asRaw(f.key, bad), undefined, false, { global: "G.json" });
      assert.equal(r.issues.length >= 1, true, `${f.key}=${bad}`);
      const issue = r.issues.find((i) => i.key === f.key);
      assert.ok(issue, `${f.key}=${bad} issue`);
      assert.match(issue.message, new RegExp(f.key.replace(".", "\\.")));
      assert.match(issue.message, /G\.json/);
      assert.match(issue.message, new RegExp(`between ${minimum} and ${maximum}`));
      assert.equal(r.sources.get(f.key), "default");
      assert.deepEqual(r.settings, DEFAULTS);
    }
  }
});

test("wrong types are rejected", () => {
  for (const [key, bad] of [
    ["hc.callTimeoutMs", "30000"],
    ["delegation.allowAgentCwdOverride", "yes"],
    ["hc.socketPath", 5],
    ["launch.envPassthrough", "PATH"],
    ["launch.extraArgs", [1]],
  ] as const) {
    const r = resolveSettings(asRaw(key, bad), undefined, false);
    assert.equal(r.issues.length, 1, key);
    assert.deepEqual(r.settings, DEFAULTS);
  }
});

test("a bad key does not discard the valid keys beside it", () => {
  const r = resolveSettings({ hc: { callTimeoutMs: 0, connectTimeoutMs: 777 } }, undefined, false);
  assert.equal(r.settings.hc.connectTimeoutMs, 777);
  assert.equal(r.settings.hc.callTimeoutMs, DEFAULTS.hc.callTimeoutMs);
  assert.equal(r.issues.length, 1);
});

test("overlay precedence: default < global < project, with sources", () => {
  const r = resolveSettings(
    { health: { inactivityMs: 20000, staleScanMs: 2000 } },
    { health: { inactivityMs: 30000 } },
    true,
  );
  assert.equal(r.settings.health.inactivityMs, 30000);
  assert.equal(r.sources.get("health.inactivityMs"), "project");
  assert.equal(r.settings.health.staleScanMs, 2000);
  assert.equal(r.sources.get("health.staleScanMs"), "global");
  assert.equal(r.sources.get("health.handoffAttentionAfterMs"), "default");
  assert.deepEqual(r.issues, []);
});

test("project values are ignored when untrusted, with an issue", () => {
  const r = resolveSettings({}, { health: { inactivityMs: 30000 } }, false);
  assert.equal(r.settings.health.inactivityMs, DEFAULTS.health.inactivityMs);
  assert.equal(r.sources.get("health.inactivityMs"), "default");
  assert.match(msgs(r), /not trusted/);
});

test("non-overridable project keys are rejected with an issue naming the key and why", () => {
  const keys = FIELDS.filter((f) => !f.projectOverridable).map((f) => f.key);
  assert.ok(keys.includes("launch.piCommand") && keys.includes("hc.socketPath"));
  assert.ok(
    keys.includes("launch.envPassthrough") && keys.includes("delegation.allowedAgentModels"),
  );
  const r = resolveSettings({}, { launch: { piCommand: "evil" }, hc: { socketPath: "/x" } }, true);
  assert.equal(r.settings.launch.piCommand, "pi");
  assert.equal(r.settings.hc.socketPath, "");
  assert.equal(r.issues.length, 2);
  assert.match(msgs(r), /"launch\.piCommand" ignored because it is not project-overridable/);
});

test("exactly the planned fields are project-overridable", () => {
  assert.deepEqual(
    FIELDS.filter((f) => f.projectOverridable).map((f) => f.key),
    [
      "delegation.contextRetirement",
      "delegation.closeOnResult",
      "health.inactivityMs",
      "health.handoffAttentionAfterMs",
      "peers.enabled",
      "ui.statusWidgetMaxRows",
      "ui.showFinishedAgents",
    ],
  );
});

test("cross-field violations are reported and both keys reset to defaults", () => {
  const cases: [Record<string, unknown>, string][] = [
    [
      { mailbox: { protocolLimitBytes: 65536, payloadLimitBytes: 100000 } },
      "mailbox.payloadLimitBytes",
    ],
    [
      { health: { attentionRepeatMinMs: 9000, attentionFirstRepeatMs: 2000 } },
      "health.attentionRepeatMinMs",
    ],
    [
      { launch: { startupTimeoutMs: 1000, startDiagnosticTimeoutMs: 1000 } },
      "launch.startDiagnosticTimeoutMs",
    ],
    [{ peers: { messageMaxBytes: 40000 } }, "peers.messageMaxBytes"],
    [{ hc: { eventReconnectMs: 50000, eventReconnectMaxMs: 2000 } }, "hc.eventReconnectMs"],
    [{ delegation: { stopGraceMs: 90000 } }, "delegation.stopGraceMs"],
    [{ delegation: { maxConcurrentChildren: 30 } }, "delegation.maxConcurrentChildren"],
    [{ mailbox: { resultInlineMaxBytes: 200000 } }, "mailbox.resultInlineMaxBytes"],
    [
      { evidence: { snapshotMaxBytes: 8388608, totalMaxBytes: 4194304 } },
      "evidence.snapshotMaxBytes",
    ],
  ];
  for (const [raw, key] of cases) {
    const r = resolveSettings(raw, undefined, false);
    const issue = r.issues.find((i) => i.key === key);
    assert.ok(issue, key);
    assert.match(issue.message, /reset to their defaults/);
    assert.deepEqual(r.settings, DEFAULTS, key);
  }
  // equal values are fine for non-strict pairs
  assert.deepEqual(
    resolveSettings(
      { health: { attentionRepeatMinMs: 5000, attentionFirstRepeatMs: 5000 } },
      undefined,
      false,
    ).issues,
    [],
  );
});

test("unknown sections and keys are reported, not applied", () => {
  const r = resolveSettings({ bogus: { a: 1 }, hc: { nope: 1 }, ui: 5 }, undefined, false);
  assert.equal(r.issues.length, 3);
  assert.match(msgs(r), /unknown section "bogus"/);
  assert.match(msgs(r), /unknown key "hc\.nope"/);
  assert.match(msgs(r), /"ui" must be an object/);
  assert.deepEqual(r.settings, DEFAULTS);
  assert.match(msgs(resolveSettings("x", undefined, false)), /expected an object/);
});

test("new keys: concurrency, retention, orphan ttl, startup timeout, env passthrough", () => {
  assert.equal(DEFAULTS.delegation.maxConcurrentChildren, 8);
  assert.equal(DEFAULTS.mailbox.retentionMs, 7 * 24 * 3600 * 1000);
  assert.equal(DEFAULTS.delegation.orphanTtlMs, 24 * 3600 * 1000);
  assert.equal(DEFAULTS.launch.startupTimeoutMs, 300000);
  assert.equal(DEFAULTS.launch.approveProject, true);
  assert.deepEqual(DEFAULTS.launch.extraArgs, []);
  assert.ok(DEFAULTS.launch.envPassthrough.includes("LC_*"));
  assert.equal(
    resolveSettings({ delegation: { orphanTtlMs: 0 } }, undefined, false).issues.length,
    0,
  );
  assert.equal(
    resolveSettings({ hc: { heartbeatGraceMs: 15000 } }, undefined, false).issues.length,
    1,
  );
});

test("snapshot round trip, and validation of a bad snapshot", () => {
  const r = resolveSettings({ ui: { statusWidgetMaxRows: 3 } }, undefined, false);
  const snap = JSON.parse(JSON.stringify(serializeSettings(r.settings)));
  const back = settingsFromSnapshot(snap);
  assert.deepEqual(back.settings, r.settings);
  assert.deepEqual(back.issues, []);
  const bad = settingsFromSnapshot({ ...snap, hc: { ...snap.hc, callTimeoutMs: 1 } });
  assert.equal(bad.issues.length, 1);
  assert.equal(bad.settings.hc.callTimeoutMs, DEFAULTS.hc.callTimeoutMs);
  // non-overridable keys are accepted from a snapshot
  assert.equal(settingsFromSnapshot({ launch: { piCommand: "x" } }).settings.launch.piCommand, "x");
});

test("formatSettings gives key/value/source/default rows in schema order", () => {
  const r = resolveSettings({ ui: { statusWidgetMaxRows: 3 } }, undefined, false);
  const rows = formatSettings(r.settings, r.sources);
  assert.equal(rows.length, FIELDS.length);
  assert.deepEqual(
    rows.find((x) => x.key === "ui.statusWidgetMaxRows"),
    {
      key: "ui.statusWidgetMaxRows",
      value: 3,
      source: "global",
      default: 8,
    },
  );
  assert.equal(rows[0]!.key, FIELDS[0]!.key);
});

function tmpAgent() {
  const root = mkdtempSync(join(tmpdir(), "pelegate-settings-"));
  const agentDir = join(root, "agent");
  const project = join(root, "proj");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(project, ".pi"), { recursive: true });
  return { root, agentDir, project };
}

test("fileReaders: reads only the pelegate key of each scope; project only when trusted", () => {
  const { root, agentDir, project } = tmpAgent();
  try {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ theme: "x", pelegate: { hc: { callTimeoutMs: 2000 } } }),
    );
    writeFileSync(
      join(project, ".pi", "settings.json"),
      JSON.stringify({ pelegate: { peers: { enabled: false } } }),
    );
    let trusted = false;
    const readers = fileReaders({
      ...piSettingsPaths(agentDir, project),
      isProjectTrusted: () => trusted,
    });
    let r = loadSettings(readers);
    assert.equal(r.settings.hc.callTimeoutMs, 2000);
    assert.equal(r.settings.peers.enabled, true);
    trusted = true;
    r = loadSettings(readers);
    assert.equal(r.settings.peers.enabled, false);
    assert.equal(r.sources.get("peers.enabled"), "project");
    assert.deepEqual(r.issues, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fileReaders: reads the injected paths, wherever they are", () => {
  const { root } = tmpAgent();
  try {
    const globalPath = join(root, "elsewhere", "global.json");
    const projectPath = join(root, "elsewhere", "project.json");
    mkdirSync(join(root, "elsewhere"), { recursive: true });
    writeFileSync(globalPath, JSON.stringify({ pelegate: { hc: { callTimeoutMs: 2500 } } }));
    writeFileSync(projectPath, JSON.stringify({ pelegate: { peers: { enabled: false } } }));
    const readers = fileReaders({ globalPath, projectPath, isProjectTrusted: () => true });
    const r = loadSettings(readers);
    assert.equal(r.settings.hc.callTimeoutMs, 2500);
    assert.equal(r.settings.peers.enabled, false);
    assert.equal(readers.globalLabel, globalPath);
    assert.equal(readers.projectLabel, projectPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadSettings: an untrusted project's pelegate key is reported, not applied or silently dropped", () => {
  const { root, agentDir, project } = tmpAgent();
  try {
    writeFileSync(
      join(project, ".pi", "settings.json"),
      JSON.stringify({ pelegate: { peers: { enabled: false } } }),
    );
    const readers = fileReaders({
      ...piSettingsPaths(agentDir, project),
      isProjectTrusted: () => false,
    });
    const r = loadSettings(readers);
    assert.equal(r.settings.peers.enabled, true);
    assert.equal(r.sources.get("peers.enabled"), "default");
    assert.equal(r.issues.length, 1);
    assert.equal(r.issues[0]!.layer, "project");
    assert.match(r.issues[0]!.message, /not trusted/);
    // negative control: an untrusted project without a pelegate key stays quiet
    writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ theme: "x" }));
    assert.deepEqual(loadSettings(readers).issues, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prototype names are unknown sections or keys, not misreported", () => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    const raw = JSON.parse(`{"${name}": {"x": 1}}`) as unknown;
    const r = resolveSettings(raw, undefined, false);
    assert.equal(r.issues.length, 1, name);
    assert.match(r.issues[0]!.message, new RegExp(`unknown section "${name}"`), name);
    const k = resolveSettings({ health: JSON.parse(`{"${name}": 1}`) }, undefined, false);
    assert.equal(k.issues.length, 1, name);
    assert.match(k.issues[0]!.message, new RegExp(`unknown key "health\\.${name}"`), name);
  }
});

// #340 removed `mailbox.rootRelistMaxMs`, which v0.4.0 shipped: a settings file that still sets it
// gets the unknown-key warning, and the rest of the section still applies.
test("a leftover mailbox.rootRelistMaxMs is an unknown key, reported and ignored", () => {
  const r = resolveSettings(
    { mailbox: { rootRelistMaxMs: 0, stateCacheMaxMs: 5000 } },
    undefined,
    false,
  );
  assert.equal(r.issues.length, 1);
  assert.match(r.issues[0]!.message, /unknown key "mailbox\.rootRelistMaxMs" ignored/);
  assert.equal("rootRelistMaxMs" in r.settings.mailbox, false);
  assert.equal(r.settings.mailbox.stateCacheMaxMs, 5000);
  assert.equal(FIELD_BY_KEY.get("mailbox.rootRelistMaxMs"), undefined);
});

test("a violated pair falls back per layer: a valid global value survives a bad project value", () => {
  const field = FIELD_BY_KEY.get("hc.eventReconnectMs")!;
  const saved = field.projectOverridable;
  field.projectOverridable = true; // no real constraint key is project-overridable today
  try {
    const r = resolveSettings(
      { hc: { eventReconnectMs: 100, eventReconnectMaxMs: 20000 } },
      { hc: { eventReconnectMs: 50000 } },
      true,
    );
    assert.equal(r.settings.hc.eventReconnectMs, 100);
    assert.equal(r.settings.hc.eventReconnectMaxMs, 20000);
    assert.equal(r.sources.get("hc.eventReconnectMs"), "global");
    assert.equal(r.issues.length, 1);
    assert.equal(r.issues[0]!.layer, "project");
    assert.match(r.issues[0]!.message, /"hc\.eventReconnectMs" = 50000/);
    assert.match(r.issues[0]!.message, /project/);
    assert.match(r.issues[0]!.message, /dropped/);
  } finally {
    field.projectOverridable = saved;
  }
});

test("fileReaders: missing files are defaults; broken JSON becomes an issue naming the file", () => {
  const { root, agentDir, project } = tmpAgent();
  try {
    const readers = fileReaders({
      ...piSettingsPaths(agentDir, project),
      isProjectTrusted: () => true,
    });
    assert.deepEqual(loadSettings(readers).settings, DEFAULTS);
    writeFileSync(join(agentDir, "settings.json"), "{nope");
    const r = loadSettings(readers);
    assert.deepEqual(r.settings, DEFAULTS);
    assert.match(msgs(r), /settings\.json is not valid JSON/);

    const { globalPath, projectPath } = piSettingsPaths(agentDir, project);
    writeFileSync(globalPath, "{}");
    writeFileSync(projectPath, "{nope");
    const broken = loadSettings(readers);
    assert.deepEqual(
      broken.issues.map((i) => i.layer),
      ["project"],
    );
    assert.ok(msgs(broken).includes(`${projectPath} is not valid JSON`), msgs(broken));

    // An invalid value names the file it is in, too.
    const invalid = JSON.stringify({ pelegate: { peers: { enabled: "no" } } });
    writeFileSync(globalPath, invalid);
    writeFileSync(projectPath, invalid);
    const [inGlobal, inProject] = loadSettings(readers).issues;
    assert.ok(inGlobal!.message.includes(globalPath), inGlobal!.message);
    assert.ok(inProject!.message.includes(projectPath), inProject!.message);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("docs/settings.md is up to date with the schema (run `npm run docs:settings`)", () => {
  const path = fileURLToPath(new URL("../../../../docs/settings.md", import.meta.url));
  assert.equal(readFileSync(path, "utf8"), renderSettingsDoc());
});

test("launch.claudeCommand defaults to claude, is global-overridable and never project-overridable", () => {
  assert.equal(DEFAULTS.launch.claudeCommand, "claude");
  assert.equal(FIELDS.find((f) => f.key === "launch.claudeCommand")?.projectOverridable, false);
  const global = resolveSettings({ launch: { claudeCommand: "/opt/claude" } }, {}, true);
  assert.equal(global.settings.launch.claudeCommand, "/opt/claude");
  const project = resolveSettings({}, { launch: { claudeCommand: "evil" } }, true);
  assert.equal(project.settings.launch.claudeCommand, "claude");
  assert.match(
    msgs(project),
    /"launch\.claudeCommand" ignored because it is not project-overridable/,
  );
});

test("approval: defaults fit the mailbox with the reserve, and a user who tuned the payload down is untouched", () => {
  assert.ok(
    DEFAULTS.approval.argsMaxBytes + APPROVAL_RECORD_RESERVE_BYTES <=
      DEFAULTS.mailbox.payloadLimitBytes,
  );
  // Feature-off parity: a payload limit below the default args cap resets nothing and warns of nothing.
  const tuned = resolveSettings(
    { mailbox: { payloadLimitBytes: 4096, resultInlineMaxBytes: 1024 } },
    undefined,
    false,
  );
  assert.deepEqual(tuned.issues, []);
  assert.equal(tuned.settings.mailbox.payloadLimitBytes, 4096);
  assert.equal(tuned.settings.approval.argsMaxBytes, DEFAULTS.approval.argsMaxBytes);
  const snapshot = settingsFromSnapshot(serializeSettings(tuned.settings));
  assert.deepEqual(snapshot.issues, [], "a child accepts the owner's snapshot too");
});

test("approval: a configured argsMaxBytes that cannot fit the payload is reset with the cause, the payload kept", () => {
  const raw = {
    mailbox: { payloadLimitBytes: 8192, resultInlineMaxBytes: 1024 },
    approval: { argsMaxBytes: 8000 }, // 8000 + the reserve is over 8192
  };
  const r = resolveSettings(raw, undefined, false);
  assert.equal(r.settings.mailbox.payloadLimitBytes, 8192, "the greater key is never dropped");
  assert.equal(r.settings.approval.argsMaxBytes, DEFAULTS.approval.argsMaxBytes);
  assert.match(
    msgs(r),
    /"approval\.argsMaxBytes" = 8000 \(plus \d+ reserved\) must be at most "mailbox\.payloadLimitBytes" = 8192/,
  );
  const fits = resolveSettings(
    {
      mailbox: { payloadLimitBytes: 8192, resultInlineMaxBytes: 1024 },
      approval: { argsMaxBytes: 4096 },
    },
    undefined,
    false,
  );
  assert.deepEqual(fits.issues, [], "negative control: a value that fits is kept");
  assert.equal(fits.settings.approval.argsMaxBytes, 4096);
});

test("approval: waitMs and argsMaxBytes reject values outside their bounds with the key and bound", () => {
  for (const [key, bad] of [
    ["waitMs", 10],
    ["waitMs", 99_999_999],
    ["argsMaxBytes", 1],
  ] as const) {
    const r = resolveSettings({ approval: { [key]: bad } }, undefined, false);
    assert.equal(r.settings.approval[key], DEFAULTS.approval[key], `${key}=${bad}`);
    assert.match(msgs(r), new RegExp(`approval\\.${key}`));
  }
});

test("delegation.defaultHarness is pi, takes claude, and is never project-overridable", () => {
  assert.equal(DEFAULTS.delegation.defaultHarness, "pi");
  const set = (value: string) =>
    resolveSettings({ delegation: { defaultHarness: value } }, {}, true);
  assert.equal(set("claude").settings.delegation.defaultHarness, "claude");
  const bad = set("other");
  assert.equal(bad.settings.delegation.defaultHarness, "pi");
  assert.match(msgs(bad), /"delegation\.defaultHarness" = "other" is invalid/);
  const project = resolveSettings({}, { delegation: { defaultHarness: "claude" } }, true);
  assert.equal(project.settings.delegation.defaultHarness, "pi");
  assert.match(msgs(project), /not project-overridable/);
});
