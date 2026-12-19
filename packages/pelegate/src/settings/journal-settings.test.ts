import assert from "node:assert/strict";
import { test } from "node:test";
import { FRAME_PREFIX_BYTES } from "../journal/format.ts";
import { resolveSettings, serializeSettings, settingsFromSnapshot } from "./resolve.ts";
import {
  type Constraint,
  CONSTRAINTS,
  DEFAULTS,
  FIELDS,
  FIELD_BY_KEY,
  JOURNAL_FRAME_PREFIX_RESERVE_BYTES,
} from "./schema.ts";

const msgs = (r: { issues: { message: string }[] }) => r.issues.map((i) => i.message).join("\n");

test("journal defaults and bounds are those of design section 12.8", () => {
  const want: Record<string, [number, number, number]> = {
    reconcileMs: [60000, 5000, 3600000],
    segmentMaxBytes: [1048576, 65536, 67108864],
    retainedSegments: [2, 2, 64],
    segmentRetentionMs: [600000, 60000, 604800000],
    frameMaxBytes: [4096, 1024, 16384],
    tailReopenAttempts: [3, 1, 20],
    noticeGraceMs: [5000, 500, 300000],
    quietWindowMs: [7200000, 60000, 172800000],
    registryRefreshMs: [30000, 1000, 600000],
    registryStaleMs: [90000, 2000, 1800000],
    statsRetentionMs: [604800000, 3600000, 2592000000],
    foreignSeriesRetentionMs: [86400000, 3600000, 7776000000],
    retryMs: [60000, 1000, 3600000],
    appendAttempts: [2, 1, 5],
    queueMaxNotices: [1024, 16, 65536],
    wakeMinIntervalMs: [100, 0, 1000],
  };
  const journal = FIELDS.filter((f) => f.section === "journal" && f.name !== "mode");
  assert.deepEqual(journal.map((f) => f.name).sort(), Object.keys(want).sort());
  for (const f of journal) {
    const [def, min, max] = want[f.name]!;
    assert.deepEqual([f.default, f.schema.minimum, f.schema.maximum], [def, min, max], f.key);
    assert.equal(f.projectOverridable, false, `${f.key} is machine-level`);
  }
});

test("a live owner's stats file can never reach journal.statsRetentionMs: its minimum is at least twice the largest rewrite interval, journal.registryRefreshMs (#270)", () => {
  const stats = FIELD_BY_KEY.get("journal.statsRetentionMs")!.schema;
  const refresh = FIELD_BY_KEY.get("journal.registryRefreshMs")!.schema;
  assert.ok(stats.minimum! >= 2 * refresh.maximum!);
});

test("journal.mode is scan, shadow or journal, defaults to journal (#281: the hard cut of design section 12.6) and rejects every other value", () => {
  assert.equal(DEFAULTS.journal.mode, "journal");
  for (const mode of ["scan", "shadow", "journal"])
    assert.equal(
      resolveSettings({ journal: { mode } }, undefined, false).settings.journal.mode,
      mode,
    );
  assert.equal(FIELD_BY_KEY.get("journal.mode")!.projectOverridable, false);
  for (const bad of ["auto", "mixed", "Journal", "", 1]) {
    const r = resolveSettings({ journal: { mode: bad } }, undefined, false);
    assert.equal(r.settings.journal.mode, DEFAULTS.journal.mode, String(bad));
    assert.match(msgs(r), /journal\.mode/, String(bad));
  }
});

test("the settings and the format agree: two frame prefixes are the reserve, and the cap minimum holds a maximal header", () => {
  assert.equal(JOURNAL_FRAME_PREFIX_RESERVE_BYTES, 2 * FRAME_PREFIX_BYTES);
  assert.equal(FIELD_BY_KEY.get("journal.frameMaxBytes")!.schema.minimum, 1024);
  // 2 x 16394 against the 65536 minimum: the rule can never break within the bounds
  const frame = FIELD_BY_KEY.get("journal.frameMaxBytes")!.schema;
  const segment = FIELD_BY_KEY.get("journal.segmentMaxBytes")!.schema;
  assert.ok(2 * frame.maximum! + JOURNAL_FRAME_PREFIX_RESERVE_BYTES <= segment.minimum!);
});

/** [rule, raw settings that break it, key that moves, value it moves to, raw settings that just satisfy it]. */
const BREAKS: [string, Record<string, unknown>, string, number, Record<string, unknown>][] = [
  [
    "retention at least twice reconcile (retention raised)",
    { journal: { reconcileMs: 3600000 } },
    "journal.segmentRetentionMs",
    7200000,
    { journal: { reconcileMs: 300000 } }, // 600000 = 2 x 300000, equal is fine
  ],
  [
    "retention below twice a custom reconcile",
    { journal: { reconcileMs: 60000, segmentRetentionMs: 119999 } },
    "journal.segmentRetentionMs",
    120000,
    { journal: { reconcileMs: 60000, segmentRetentionMs: 120000 } },
  ],
  [
    "notice grace at most half of reconcile (grace lowered)",
    { journal: { noticeGraceMs: 30001 } },
    "journal.noticeGraceMs",
    30000,
    { journal: { noticeGraceMs: 30000 } },
  ],
  [
    "grace follows a shorter reconcile",
    { journal: { reconcileMs: 5000 } },
    "journal.noticeGraceMs",
    2500,
    { journal: { reconcileMs: 10000 } },
  ],
  [
    "quiet window at least twice mailbox.gcIntervalMs (window raised)",
    { journal: { quietWindowMs: 60000 } },
    "journal.quietWindowMs",
    7200000,
    { journal: { quietWindowMs: 7200000 } },
  ],
  [
    "quiet window follows a longer gc interval",
    { mailbox: { gcIntervalMs: 86400000 } },
    "journal.quietWindowMs",
    172800000,
    { mailbox: { gcIntervalMs: 3600000 } },
  ],
  [
    "registry stale at least twice refresh (stale raised)",
    { journal: { registryStaleMs: 59999 } },
    "journal.registryStaleMs",
    60000,
    { journal: { registryStaleMs: 60000 } },
  ],
  [
    "stale follows a slower refresh",
    { journal: { registryRefreshMs: 600000 } },
    "journal.registryStaleMs",
    1200000,
    { journal: { registryRefreshMs: 45000 } }, // 90000 default stale = 2 x 45000
  ],
  [
    "registry stale at least twice grace plus a walk poll (stale raised)",
    { journal: { registryRefreshMs: 1000, registryStaleMs: 19999 } },
    "journal.registryStaleMs",
    20000, // 2 x 5000 + 10000
    { journal: { registryRefreshMs: 1000, registryStaleMs: 20000 } },
  ],
  [
    "stale follows a longer grace",
    {
      journal: {
        reconcileMs: 600000,
        segmentRetentionMs: 1200000,
        noticeGraceMs: 300000,
      },
    },
    "journal.registryStaleMs",
    610000,
    {
      journal: {
        reconcileMs: 600000,
        segmentRetentionMs: 1200000,
        noticeGraceMs: 40000,
      },
    },
  ],
  [
    "stale follows a longer walk poll maximum",
    {
      mailbox: { watchFallbackPollMaxMs: 60000 },
      journal: { registryRefreshMs: 1000, registryStaleMs: 60000 },
    },
    "journal.registryStaleMs",
    70000,
    {
      mailbox: { watchFallbackPollMaxMs: 60000 },
      journal: { registryRefreshMs: 1000, registryStaleMs: 70000 },
    },
  ],
  [
    "stale follows a base walk poll above its maximum, the interval the poll runs at",
    {
      mailbox: { watchFallbackPollMs: 60000, watchFallbackPollMaxMs: 50 },
      journal: { registryRefreshMs: 1000, registryStaleMs: 2000 },
    },
    "journal.registryStaleMs",
    70000,
    {
      mailbox: { watchFallbackPollMs: 60000, watchFallbackPollMaxMs: 50 },
      journal: { registryRefreshMs: 1000, registryStaleMs: 70000 },
    },
  ],
  [
    "a foreign series is kept at least as long as a dead series of this host (foreign retention raised)",
    { journal: { segmentRetentionMs: 604800000 } },
    "journal.foreignSeriesRetentionMs",
    604800000,
    { journal: { segmentRetentionMs: 86400000 } }, // equal to the default foreign retention is fine
  ],
];

test("each cross-field rule fails on a value that breaks it and holds on the boundary", () => {
  for (const [rule, broken, key, to, fine] of BREAKS) {
    const r = resolveSettings(broken, undefined, false, { global: "G.json" });
    const [section, name] = key.split(".") as [string, string];
    assert.equal(
      (r.settings as never as Record<string, Record<string, number>>)[section]![name],
      to,
      rule,
    );
    const issue = r.issues.find((i) => i.key === key);
    assert.ok(issue, `${rule}: an issue names the moved key`);
    assert.match(issue.message, /G\.json/, `${rule}: names where to fix it`);
    assert.match(issue.message, /raised|lowered/, rule);
    assert.equal(r.issues.length, 1, `${rule}: only the broken pair is reported: ${msgs(r)}`);
    const ok = resolveSettings(fine, undefined, false);
    assert.deepEqual(ok.issues, [], `${rule}: boundary value is accepted`);
  }
});

test("the stale rule names the walk poll it added and applies to the grace after the grace rule lowered it", () => {
  const r = resolveSettings(
    {
      mailbox: { watchFallbackPollMaxMs: 60000 },
      journal: { registryStaleMs: 60000 },
    },
    undefined,
    false,
  );
  assert.match(
    msgs(r),
    /at least 2 x "journal\.noticeGraceMs" \+ the larger of "mailbox\.watchFallbackPollMs" = 1000 and "mailbox\.watchFallbackPollMaxMs" = 60000: "journal\.registryStaleMs" was raised to 70000/,
  );
  // A 300000 grace is lowered to half the 60000 reconcile first, so the stale age needs only
  // 2 x 30000 + 10000: had the rule run on the configured grace it would have raised it to 610000.
  const lowered = resolveSettings(
    { journal: { noticeGraceMs: 300000, registryStaleMs: 70000 } },
    undefined,
    false,
  );
  assert.equal(lowered.settings.journal.noticeGraceMs, 30000);
  assert.equal(lowered.settings.journal.registryStaleMs, 70000);
  assert.deepEqual(
    lowered.issues.map((i) => i.key),
    ["journal.noticeGraceMs"],
  );
});

test("every rule is a registered constraint with the factor and reserve the design gives", () => {
  const rules = CONSTRAINTS.filter(
    (c) => c.greater.startsWith("journal.") || c.lesser.startsWith("journal."),
  );
  assert.deepEqual(
    rules.map((c) => [c.lesser, c.greater, c.factor, c.reserve ?? 0, c.plusLargestOf, c.adjust]),
    [
      ["journal.reconcileMs", "journal.segmentRetentionMs", 2, 0, undefined, "greater"],
      ["journal.frameMaxBytes", "journal.segmentMaxBytes", 2, 20, undefined, "lesser"],
      ["journal.noticeGraceMs", "journal.reconcileMs", 2, 0, undefined, "lesser"],
      [
        "journal.noticeGraceMs",
        "journal.registryStaleMs",
        2,
        0,
        ["mailbox.watchFallbackPollMs", "mailbox.watchFallbackPollMaxMs"],
        "greater",
      ],
      ["mailbox.gcIntervalMs", "journal.quietWindowMs", 2, 0, undefined, "greater"],
      ["journal.registryRefreshMs", "journal.registryStaleMs", 2, 0, undefined, "greater"],
      [
        "journal.segmentRetentionMs",
        "journal.foreignSeriesRetentionMs",
        undefined,
        0,
        undefined,
        "greater",
      ],
    ],
  );
});

test("only a rule that raises its greater side adds plusLargestOf, which the drop path and lowering ignore", () => {
  for (const c of CONSTRAINTS)
    if (c.plusLargestOf) assert.equal(c.adjust, "greater", `${c.lesser}/${c.greater}`);
  // The Constraint type refuses it elsewhere; these lines fail typecheck if that ever loosens.
  const refused: Constraint[] = [
    // @ts-expect-error plusLargestOf with a lowered lesser side
    { lesser: "a", greater: "b", adjust: "lesser", plusLargestOf: ["c"] },
    // @ts-expect-error plusLargestOf on a rule that drops values
    { lesser: "a", greater: "b", plusLargestOf: ["c"] },
  ];
  assert.equal(refused.length, 2);
});

test("a rule with plusLargestOf holds at both defaults with the added keys at their maximums", () => {
  // adjustPair files a moved value under the layer that set either side, so a pair whose two sides
  // are defaults must never break, whatever a user sets the added keys to.
  const def = (k: string) => FIELD_BY_KEY.get(k)!.default as number;
  const rules = CONSTRAINTS.filter((c) => c.plusLargestOf);
  assert.ok(rules.length > 0);
  for (const c of rules) {
    const plus = c.plusLargestOf!;
    const need =
      def(c.lesser) * (c.factor ?? 1) +
      (c.reserve ?? 0) +
      Math.max(...plus.map((k) => FIELD_BY_KEY.get(k)!.schema.maximum!));
    assert.ok(
      need <= def(c.greater),
      `${c.greater} default fits ${c.lesser} default + ${plus.join("/")} maximums`,
    );
  }
  const atMax = resolveSettings(
    { mailbox: { watchFallbackPollMs: 60000, watchFallbackPollMaxMs: 60000 } },
    undefined,
    false,
  );
  assert.deepEqual(atMax.issues, []);
  assert.equal(atMax.settings.journal.registryStaleMs, DEFAULTS.journal.registryStaleMs);
});

test("every rule can be met inside the moved key's own bounds, at the other key's extremes", () => {
  for (const c of CONSTRAINTS.filter((x) => x.adjust)) {
    const lesser = FIELD_BY_KEY.get(c.lesser)!.schema;
    const greater = FIELD_BY_KEY.get(c.greater)!.schema;
    const factor = c.factor ?? 1;
    // A key the rule adds never moves, so the moved key must fit it at its own extreme too.
    const plusMax = Math.max(
      0,
      ...(c.plusLargestOf ?? []).map((k) => FIELD_BY_KEY.get(k)!.schema.maximum!),
    );
    const reserve = (c.reserve ?? 0) + plusMax;
    if (c.adjust === "greater") {
      assert.ok(
        lesser.maximum! * factor + reserve <= greater.maximum!,
        `${c.greater} can be raised to fit ${c.lesser} at its maximum`,
      );
    } else {
      assert.ok(
        Math.floor((greater.minimum! - reserve) / factor) >= lesser.minimum!,
        `${c.lesser} can be lowered to fit ${c.greater} at its minimum`,
      );
    }
  }
});

test("the frame and segment rule would lower the cap if its bounds ever allowed a break", () => {
  const frame = FIELD_BY_KEY.get("journal.frameMaxBytes")!;
  const saved = frame.schema.maximum;
  frame.schema.maximum = 100000; // widen the bound only for this check: the shipped bounds cannot break the rule
  try {
    const r = resolveSettings(
      { journal: { segmentMaxBytes: 65536, frameMaxBytes: 40000 } },
      undefined,
      false,
    );
    assert.equal(r.settings.journal.frameMaxBytes, Math.floor((65536 - 20) / 2));
    assert.match(msgs(r), /"journal\.frameMaxBytes" was lowered/);
    const fits = resolveSettings(
      { journal: { segmentMaxBytes: 65536, frameMaxBytes: 32758 } },
      undefined,
      false,
    );
    assert.deepEqual(fits.issues, []);
  } finally {
    frame.schema.maximum = saved;
  }
});

test("an adjusted value is not silently changed back: a snapshot of it resolves clean and keeps it", () => {
  const r = resolveSettings({ journal: { reconcileMs: 3600000 } }, undefined, false);
  assert.equal(r.settings.journal.segmentRetentionMs, 7200000);
  const back = settingsFromSnapshot(JSON.parse(JSON.stringify(serializeSettings(r.settings))));
  assert.deepEqual(back.issues, []);
  assert.deepEqual(back.settings, r.settings);
  assert.equal(
    r.sources.get("journal.segmentRetentionMs"),
    "global",
    "reported as derived from a global value",
  );
});

test("out-of-bounds journal values fall back to their defaults with the bound named, and untouched defaults resolve clean", () => {
  assert.deepEqual(resolveSettings({}, undefined, false).settings.journal, DEFAULTS.journal);
  for (const [key, bad] of [
    ["reconcileMs", 4999],
    ["retainedSegments", 1],
    ["frameMaxBytes", 1023],
    ["frameMaxBytes", 16385],
    ["tailReopenAttempts", 0],
    ["registryStaleMs", 1999],
  ] as const) {
    const r = resolveSettings({ journal: { [key]: bad } }, undefined, false);
    assert.equal(r.settings.journal[key], DEFAULTS.journal[key], `${key}=${bad}`);
    assert.match(msgs(r), new RegExp(`journal\\.${key}`));
  }
});
