import { Type, type Static, type TSchema } from "typebox";
import { delegationSection } from "./sections/delegation.ts";
import { evidenceSection } from "./sections/evidence.ts";
import { hcSection } from "./sections/hc.ts";
import { healthSection } from "./sections/health.ts";
import { inspectSection } from "./sections/inspect.ts";
import { launchSection } from "./sections/launch.ts";
import { lockSection } from "./sections/lock.ts";
import { mailboxSection } from "./sections/mailbox.ts";
import { peersSection } from "./sections/peers.ts";
import { runtimeSection } from "./sections/runtime.ts";
import { toolsSection } from "./sections/tools.ts";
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
    health: healthSection,
    mailbox: mailboxSection,
    evidence: evidenceSection,
    inspect: inspectSection,
    transcript: transcriptSection,
    peers: peersSection,
    ui: uiSection,
    lock: lockSection,
    tools: toolsSection,
    runtime: runtimeSection,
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

/** `lesser <= greater`, or `lesser < greater` when `strict`. */
export interface Constraint {
  lesser: string;
  greater: string;
  strict?: true;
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
];
