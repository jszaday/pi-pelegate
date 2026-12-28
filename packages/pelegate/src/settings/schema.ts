import { Type, type Static, type TSchema } from "typebox";
import { approvalSection } from "./sections/approval.ts";
import { delegationSection } from "./sections/delegation.ts";
import { evidenceSection } from "./sections/evidence.ts";
import { hcSection } from "./sections/hc.ts";
import { healthSection } from "./sections/health.ts";
import { inspectSection } from "./sections/inspect.ts";
import { journalSection } from "./sections/journal.ts";
import { launchSection } from "./sections/launch.ts";
import { lockSection } from "./sections/lock.ts";
import { mailboxSection } from "./sections/mailbox.ts";
import { peersSection } from "./sections/peers.ts";
import { runtimeSection } from "./sections/runtime.ts";
import { toolsSection } from "./sections/tools.ts";
import { traceSection } from "./sections/trace.ts";
import { transcriptSection } from "./sections/transcript.ts";
import { uiSection } from "./sections/ui.ts";

/**
 * The one schema for every tunable. Add or remove a key by editing its file in `sections/`;
 * a new domain is one import and one line below. Numeric literals may appear only here and in `sections/`.
 */
export const SettingsSchema = Type.Object(
  {
    hc: hcSection,
    launch: launchSection,
    delegation: delegationSection,
    approval: approvalSection,
    health: healthSection,
    mailbox: mailboxSection,
    journal: journalSection,
    evidence: evidenceSection,
    inspect: inspectSection,
    transcript: transcriptSection,
    peers: peersSection,
    ui: uiSection,
    lock: lockSection,
    tools: toolsSection,
    runtime: runtimeSection,
    trace: traceSection,
  },
  { additionalProperties: false },
);

export type Settings = Static<typeof SettingsSchema>;

/** One leaf key, as found by walking the schema. */
export interface Field {
  /** Dotted path such as `hc.callTimeoutMs`. */
  key: string;
  section: string;
  name: string;
  schema: TSchema & {
    default: unknown;
    minimum?: number;
    maximum?: number;
    unit?: string;
    description?: string;
  };
  default: unknown;
  projectOverridable: boolean;
}

function collectFields(): Field[] {
  const out: Field[] = [];
  for (const [section, sectionSchema] of Object.entries(SettingsSchema.properties)) {
    for (const [name, leaf] of Object.entries(
      sectionSchema.properties as Record<string, TSchema>,
    )) {
      const schema = leaf as Field["schema"];
      out.push({
        key: `${section}.${name}`,
        section,
        name,
        schema,
        default: schema.default,
        projectOverridable:
          (schema as { projectOverridable?: unknown }).projectOverridable === true,
      });
    }
  }
  return out;
}

/** Every leaf key in schema order. */
export const FIELDS: readonly Field[] = collectFields();
export const FIELD_BY_KEY: ReadonlyMap<string, Field> = new Map(FIELDS.map((f) => [f.key, f]));

/** Built from the leaf defaults above; there is no second hand-written copy. */
export const DEFAULTS: Settings = (() => {
  const out: Record<string, Record<string, unknown>> = {};
  for (const sectionName of Object.keys(SettingsSchema.properties)) out[sectionName] = {};
  for (const f of FIELDS) out[f.section]![f.name] = structuredClone(f.default);
  return out as Settings;
})();

/**
 * `lesser <= greater`, or `lesser < greater` when `strict`; `lesser + reserve <= greater` with a
 * `reserve`; in full, `lesser * factor * timesKey + reserve <= greater` (`constraintNeed`).
 */
interface ConstraintBase {
  lesser: string;
  greater: string;
  strict?: true;
  /** Fixed amount the lesser value needs on top of itself, such as a record envelope around a payload. */
  reserve?: number;
  /**
   * Only the lesser key is reset when the pair breaks. For a constraint added after the greater key
   * existed: a user who tuned `greater` and never touched `lesser` keeps their setting, and the
   * code that uses `lesser` clamps to what `greater` allows.
   */
  lesserOnly?: true;
  /** The lesser value counts this many times: `lesser * factor + reserve <= greater`. Default 1. */
  factor?: number;
  /**
   * A third key whose value multiplies the lesser one, where the count is itself a setting. A broken
   * rule resets it like the other two. Not supported with `adjust`.
   */
  timesKey?: string;
}

/**
 * A rule with `adjust` resolves a broken pair by moving one side to the nearest value that satisfies
 * it (raise the greater or lower the lesser) instead of dropping values to a lower layer. The moved
 * key's bounds must admit the result at the other key's own bounds, which a test checks.
 */
export type Constraint = ConstraintBase & { adjust?: "lesser" | "greater" };

/**
 * Bytes a tool-approval request record needs besides its arguments: the envelope, ids, tool name
 * and deadline. The record carries the arguments as a JSON object, so its size is this plus the
 * argument bytes; the cross-check below keeps that under the mailbox limits (design-tool-approval.md).
 */
export const APPROVAL_RECORD_RESERVE_BYTES = 2048;

/**
 * Bytes of frame prefix (magic, length, CRC-32) a journal segment spends on each of its two
 * smallest frames: `journal.segmentMaxBytes` must hold a header and one full notice, so twice
 * `journal.frameMaxBytes` plus this reserve. The journal layer's `FRAME_PREFIX_BYTES` times two
 * must equal it; a journal test pins that, since `settings/` cannot import the journal layer.
 */
export const JOURNAL_FRAME_PREFIX_RESERVE_BYTES = 20;

/**
 * Room a trace reader needs above `trace.fileMaxBytes`: a file may pass that size by one batch and
 * starts with a head. 256 KiB holds the largest batch (512 records of up to 384 bytes, 192 KiB) and
 * a 64 KiB head; both sizes are estimates.
 */
export const TRACE_READ_RESERVE_BYTES = 262144;

/** The value `c.greater` must reach (or exceed, when strict), given a reader of the other values. */
export function constraintNeed(c: Constraint, value: (key: string) => number): number {
  const times = (c.factor ?? 1) * (c.timesKey ? value(c.timesKey) : 1);
  return value(c.lesser) * times + (c.reserve ?? 0);
}

export const CONSTRAINTS: readonly Constraint[] = [
  { lesser: "mailbox.payloadLimitBytes", greater: "mailbox.protocolLimitBytes" },
  { lesser: "health.attentionRepeatMinMs", greater: "health.attentionFirstRepeatMs" },
  { lesser: "launch.startDiagnosticTimeoutMs", greater: "launch.startupTimeoutMs", strict: true },
  { lesser: "peers.messageMaxBytes", greater: "peers.recordMaxBytes" },
  { lesser: "hc.eventReconnectMs", greater: "hc.eventReconnectMaxMs" },
  { lesser: "delegation.stopGraceMs", greater: "delegation.interruptRecoveryGraceMs" },
  { lesser: "delegation.maxConcurrentChildren", greater: "delegation.maxScopeAgents" },
  { lesser: "mailbox.resultInlineMaxBytes", greater: "mailbox.payloadLimitBytes" },
  { lesser: "evidence.snapshotMaxBytes", greater: "evidence.totalMaxBytes" },
  {
    lesser: "approval.argsMaxBytes",
    greater: "mailbox.payloadLimitBytes",
    reserve: APPROVAL_RECORD_RESERVE_BYTES,
    lesserOnly: true,
  },
  // Journal rules (docs/design-mailbox-journal.md section 10): each moves the dependent side.
  {
    lesser: "journal.reconcileMs",
    greater: "journal.segmentRetentionMs",
    factor: 2,
    adjust: "greater",
  },
  {
    lesser: "journal.frameMaxBytes",
    greater: "journal.segmentMaxBytes",
    factor: 2,
    reserve: JOURNAL_FRAME_PREFIX_RESERVE_BYTES,
    adjust: "lesser",
  },
  { lesser: "journal.noticeGraceMs", greater: "journal.reconcileMs", factor: 2, adjust: "lesser" },
  {
    lesser: "mailbox.gcIntervalMs",
    greater: "journal.quietWindowMs",
    factor: 2,
    adjust: "greater",
  },
  {
    lesser: "journal.registryRefreshMs",
    greater: "journal.registryStaleMs",
    factor: 2,
    adjust: "greater",
  },
  // A writer's last record (closed, or about to be) is never refreshed again, and the follower reads
  // the registry at most once per journal.registryRefreshMs on polls every
  // mailbox.watchFallbackPollMs, so the record must stay fresh for about refresh + poll for its
  // drops or failure to be read at all. With the rule above, stale >= 2 x poll implies that.
  {
    lesser: "mailbox.watchFallbackPollMs",
    greater: "journal.registryStaleMs",
    factor: 2,
    adjust: "greater",
  },
  // A foreign series is never kept for less time than a dead series of this host (#256).
  {
    lesser: "journal.segmentRetentionMs",
    greater: "journal.foreignSeriesRetentionMs",
    adjust: "greater",
  },
  // Trace rules (docs/design-trace.md sections 3, 4 and 8).
  { lesser: "trace.batchMax", greater: "trace.bufferMax" },
  // readMaxBytes must be at least fileMaxBytes + 256 KiB, the room for one batch and a head.
  {
    lesser: "trace.fileMaxBytes",
    greater: "trace.readMaxBytes",
    reserve: TRACE_READ_RESERVE_BYTES,
  },
  // One process's full window: fileMaxBytes x filesPerProcess. After the rule above, because a
  // reset here only returns fileMaxBytes to its default, which every readMaxBytes admits.
  {
    lesser: "trace.fileMaxBytes",
    greater: "trace.totalMaxBytes",
    timesKey: "trace.filesPerProcess",
  },
  { lesser: "trace.sweepMs", greater: "trace.maxAgeMs", strict: true },
];
