import { bool, bytes, count, depth, ms, section, strList } from "../fields.ts";

export const delegationSection = section({
  maxAgentDepth: depth({
    default: 2,
    minimum: 0,
    maximum: 8,
    description: "Deepest allowed delegation nesting. 0 disables delegation.",
  }),
  maxConcurrentChildren: count({
    default: 8,
    minimum: 1,
    maximum: 64,
    description: "Most live children one owner may have at once.",
  }),
  allowAgentCwdOverride: bool({
    default: false,
    description: "Let delegate_agent choose a working directory. Never project-overridable.",
  }),
  allowAgentModelOverrides: bool({
    default: false,
    description: "Let delegate_agent choose a model. Never project-overridable.",
  }),
  allowedAgentModels: strList({
    default: [],
    description: "Model ids delegate_agent may request. Never project-overridable.",
  }),
  contextRetirement: bool({
    default: true,
    description: "Refuse to resume agents whose session context is retired.",
    po: true,
  }),
  childrenOutliveOwner: bool({
    default: true,
    description: "Children keep running (outlive_parent) when the owner's terminal closes.",
  }),
  settleTimeoutMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 600000,
    description: "Time to wait for a child to settle after an interrupt or stop request.",
  }),
  interruptRecoveryGraceMs: ms({
    default: 60000,
    minimum: 1000,
    maximum: 600000,
    description:
      "Time a child has to acknowledge an interrupt before hc terminal.interrupt is used. Must be at least stopGraceMs.",
  }),
  stopGraceMs: ms({
    default: 5000,
    minimum: 0,
    maximum: 120000,
    description: "Time between interrupt and kill when stopping an agent.",
  }),
  orphanTtlMs: ms({
    default: 86400000,
    minimum: 0,
    maximum: 2592000000,
    description:
      "An orphaned child whose owner never returns is stopped after this long. 0 disables the cleanup.",
  }),
  definitionFileMaxBytes: bytes({
    default: 262144,
    minimum: 1024,
    maximum: 4194304,
    description:
      "Largest agent definition file (.md) that is read; bigger files are skipped with a warning.",
  }),
  definitionBodyFileMaxBytes: bytes({
    default: 1048576,
    minimum: 1024,
    maximum: 16777216,
    description:
      "Largest file a definition body may include with an @/path line; a bigger file fails the launch.",
  }),
  definitionContextGitTimeoutMs: ms({
    default: 2000,
    minimum: 100,
    maximum: 60000,
    description:
      "Time allowed for the git call that finds the project root when a definition inherits only part of the context files. On timeout the working directory counts as the project root.",
  }),
});
