// Typebox schemas for the three non-record mailbox files (state.json, startup.json,
// bootstrap.json). Each asserts at compile time that it matches the frozen port type. Record kinds
// keep their schemas in src/kinds/.

import { Type, type Static } from "typebox";
import type { AgentState, BootstrapRecord, StartupOutcome } from "../ports/records.ts";
import { BACKGROUND_TASK_ID_PATTERN, BACKGROUND_TASK_IDS_MAX } from "../kinds/background-tasks.ts";
import { Attachments, NonEmpty, ResultBindingSchema, Timestamp, Uuid } from "../kinds/common.ts";
import type { Assert, Equals } from "../kinds/contract.ts";

const Version = () => Type.Literal(1);
const Strict = { additionalProperties: false } as const;

const Lifecycle = Type.Union([
  Type.Literal("starting"),
  Type.Literal("accepted"),
  Type.Literal("running"),
  Type.Literal("awaiting-owner"),
  Type.Literal("settled"),
  Type.Literal("exited"),
]);

const AckCodeSchema = Type.Union([
  Type.Literal("busy"),
  Type.Literal("idle"),
  Type.Literal("invalid"),
  Type.Literal("identity"),
  Type.Literal("delivery"),
  Type.Literal("incompatible"),
]);

export const AgentStateSchema = Type.Object(
  {
    version: Version(),
    runId: Uuid(),
    ownerSessionId: NonEmpty(),
    scopeId: NonEmpty(),
    label: NonEmpty(),
    terminalId: Type.Optional(NonEmpty()),
    coreId: Type.Optional(NonEmpty()),
    piSessionId: NonEmpty(),
    piSessionFile: Type.Optional(NonEmpty()),
    childHarness: Type.Optional(Type.Literal("claude")),
    modelSource: Type.Optional(
      Type.Union([
        Type.Literal("override"),
        Type.Literal("owner"),
        Type.Literal("definition"),
        Type.Literal("host default"),
      ]),
    ),
    modelTier: Type.Optional(NonEmpty()),
    definition: NonEmpty(),
    cwd: NonEmpty(),
    depth: Type.Integer({ minimum: 0 }),
    lifecycle: Lifecycle,
    activeRequestId: Type.Optional(Uuid()),
    pendingAskId: Type.Optional(Uuid()),
    completedRequestId: Type.Optional(Uuid()),
    lastActivityAt: Type.Optional(Timestamp()),
    model: Type.Optional(NonEmpty()),
    thinking: Type.Optional(NonEmpty()),
    contextPercent: Type.Optional(Type.Number({ minimum: 0 })),
    usage: Type.Optional(
      Type.Object(
        {
          input: Type.Integer({ minimum: 0 }),
          output: Type.Integer({ minimum: 0 }),
          cacheRead: Type.Integer({ minimum: 0 }),
          cacheWrite: Type.Integer({ minimum: 0 }),
          cost: Type.Number({ minimum: 0 }),
        },
        Strict,
      ),
    ),
    backgroundTasks: Type.Optional(
      Type.Object(
        {
          count: Type.Integer({ minimum: 1 }),
          ids: Type.Array(Type.String({ pattern: BACKGROUND_TASK_ID_PATTERN }), {
            maxItems: BACKGROUND_TASK_IDS_MAX,
          }),
        },
        Strict,
      ),
    ),
    pendingInterrupt: Type.Optional(
      Type.Object(
        {
          recordId: Uuid(),
          requestId: Uuid(),
          acceptedAt: Timestamp(),
          settledAt: Type.Optional(Timestamp()),
          earlier: Type.Optional(Type.Array(Uuid())),
        },
        Strict,
      ),
    ),
    interruptNotice: Type.Optional(Type.Object({ requestId: Uuid(), text: NonEmpty() }, Strict)),
    owedOutcome: Type.Optional(
      Type.Object(
        { id: Uuid(), requestId: Uuid(), text: NonEmpty(), attachments: Attachments() },
        Strict,
      ),
    ),
    lastAck: Type.Optional(
      Type.Object(
        {
          recordId: Uuid(),
          accepted: Type.Boolean(),
          code: Type.Optional(AckCodeSchema),
          message: Type.Optional(Type.String()),
          acknowledgedAt: Timestamp(),
        },
        Strict,
      ),
    ),
    lastSequencedId: Type.Optional(Uuid()),
    handoffSelection: Type.Optional(
      Type.Object({ requestId: Uuid(), bindings: Type.Array(ResultBindingSchema) }, Strict),
    ),
    resultError: Type.Optional(
      Type.Object(
        {
          code: Type.Literal("write_failure"),
          message: NonEmpty(),
          requestId: Uuid(),
          attempts: Type.Integer({ minimum: 1 }),
          failedAt: Timestamp(),
        },
        Strict,
      ),
    ),
    stoppingAt: Type.Optional(Timestamp()),
    pendingApproval: Type.Optional(
      Type.Object({ id: Uuid(), tool: NonEmpty(), expiresAt: Timestamp() }, Strict),
    ),
    approvalGrants: Type.Optional(Type.Array(NonEmpty())),
    lastApproval: Type.Optional(
      Type.Object(
        {
          id: Uuid(),
          tool: NonEmpty(),
          outcome: Type.Union([
            Type.Literal("approved"),
            Type.Literal("denied"),
            Type.Literal("expired"),
            Type.Literal("withdrawn"),
          ]),
          at: Timestamp(),
          decidedBy: Type.Optional(NonEmpty()),
        },
        Strict,
      ),
    ),
    updatedAt: Timestamp(),
  },
  Strict,
);
export type AgentStateMatchesPort = Assert<Equals<Static<typeof AgentStateSchema>, AgentState>>;

const StartupStageSchema = Type.Union([
  Type.Literal("identity"),
  Type.Literal("bootstrap"),
  Type.Literal("definition"),
  Type.Literal("mailbox_state"),
  Type.Literal("request_observer"),
  Type.Literal("settings"),
]);

const startupIdentity = {
  version: Version(),
  runId: Uuid(),
  ownerSessionId: NonEmpty(),
  scopeId: NonEmpty(),
  label: NonEmpty(),
  at: Timestamp(),
};

export const StartupOutcomeSchema = Type.Union([
  Type.Object(
    {
      ...startupIdentity,
      status: Type.Literal("ready"),
      echo: Type.Optional(
        Type.Object(
          {
            model: Type.Optional(NonEmpty()),
            cwd: Type.Optional(NonEmpty()),
            sessionId: Type.Optional(NonEmpty()),
          },
          Strict,
        ),
      ),
    },
    Strict,
  ),
  Type.Object(
    {
      ...startupIdentity,
      status: Type.Literal("failed"),
      stage: StartupStageSchema,
      error: NonEmpty(),
    },
    Strict,
  ),
]);
// The port intersects a shared identity with each status arm, which `Equals` cannot see through,
// so assert assignability both ways instead.
export type StartupSchemaAssignableToPort = Assert<
  Static<typeof StartupOutcomeSchema> extends StartupOutcome ? true : false
>;
export type PortAssignableToStartupSchema = Assert<
  StartupOutcome extends Static<typeof StartupOutcomeSchema> ? true : false
>;

export const BootstrapSchema = Type.Object(
  {
    version: Version(),
    pelegateVersion: NonEmpty(),
    runId: Uuid(),
    ownerSessionId: NonEmpty(),
    scopeId: NonEmpty(),
    label: NonEmpty(),
    depth: Type.Integer({ minimum: 0 }),
    definition: NonEmpty(),
    allowedDefinitions: Type.Array(NonEmpty()),
    childSessionId: Type.Optional(NonEmpty()),
    settings: Type.Unknown(),
  },
  Strict,
);
export type BootstrapMatchesPort = Assert<Equals<Static<typeof BootstrapSchema>, BootstrapRecord>>;

/** Processed-id file of one recipient side. */
export const ProcessedSchema = Type.Object(
  { version: Version(), ids: Type.Array(NonEmpty()) },
  Strict,
);
