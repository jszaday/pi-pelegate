// The message-kind contract (design section 2.3, amendment A4). One file per kind exports a
// KindDef; kinds/registry.ts lists them. The store reads `storage`, the delivery code reads
// `delivery`, and nothing else switches on a kind's name.

import type { TSchema } from "typebox";
import type { KindName } from "../ports/records.ts";
import type { RecipientSide } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";

/** A dotted settings key whose value is a number, such as `mailbox.protocolLimitBytes`. */
export type NumericSettingsKey = {
  [S in keyof Settings]: {
    [F in keyof Settings[S]]: Settings[S][F] extends number ? `${S & string}.${F & string}` : never;
  }[keyof Settings[S]];
}[keyof Settings];

/**
 * Where and how a kind's records are written.
 *
 * Decision: kinds that travel in the same direction share one `directory`, so the store's
 * monotonic sequence number orders them against each other (a steer written after a request is
 * always injected after it). Filenames come from `recordFileName` in kinds/naming.ts.
 */
export interface KindStorage {
  /** Subdirectory of the mailbox: `to-child`, `to-owner`, or `inbox` for peers. */
  directory: string;
  /** Filename tag, kebab-case, unique across kinds. */
  prefix: string;
  /** Largest serialized record, in bytes; enforced on write and read. */
  sizeLimitKey: NumericSettingsKey;
  /** Largest message body (`text`/`question`), in bytes; checked before writing. */
  bodyLimitKey?: NumericSettingsKey;
  /** At most one record of this kind per `requestId` (#479): `append` returns the stored one. */
  onePerRequest?: true;
}

/**
 * How a record enters the recipient's pi session.
 * - `prompt`: a new user turn (queued as follow-up while streaming).
 * - `steer`: into the running turn (deliverAs `steer`), or a new turn when idle.
 * - `interrupt`: abort the current operation if any, then `prompt`.
 * - `notify`: through Notifier into the owner's context, waking it (`triggerTurn`).
 * - `answer`: resolves a wait inside the recipient process (a held tool call); never injected into
 *   the session and never held behind an earlier held record.
 */
export type Injection = "prompt" | "steer" | "interrupt" | "notify" | "answer";

/**
 * When the record file may be deleted.
 * - `processed`: once the recipient marked it processed.
 * - `collected`: kept for correlation (requests, results, the pending ask) until mailbox
 *   retention removes the mailbox.
 */
export type Retention = "processed" | "collected";

export interface DeliveryPolicy {
  recipient: RecipientSide;
  injection: Injection;
  /**
   * The recipient drops a record whose id it already processed (at-least-once delivery,
   * amendment A9). True for every kind; kept explicit so a kind cannot silently opt out.
   */
  dedupeById: true;
  /** `state`: the child records acceptance or refusal in `AgentState.lastAck`. */
  ack: "state" | "none";
  retention: Retention;
  /**
   * For `notify` injection: whether delivery triggers a turn on an idle owner. Ignored for other
   * injections (a child prompt starts a turn by itself).
   */
  wake: boolean;
}

export interface KindDef<K extends KindName = KindName> {
  name: K;
  /** Typebox schema whose Static type equals RecordKindMap[K] (asserted in each kind file). */
  schema: TSchema;
  storage: KindStorage;
  delivery: DeliveryPolicy;
}

/** A KindDef of any kind, keeping the name-to-def link. */
export type AnyKindDef = { [K in KindName]: KindDef<K> }[KindName];

/** True exactly when A and B are the same type. */
export type Equals<A, B> =
  (<T>() => T extends A ? true : false) extends <T>() => T extends B ? true : false ? true : false;

/** Compile error unless T is `true`. */
export type Assert<T extends true> = T;
