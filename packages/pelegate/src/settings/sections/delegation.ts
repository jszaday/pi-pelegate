import { Type } from "typebox";
import { bool, bytes, count, depth, ms, section, strList } from "../fields.ts";

/** The words a neutral definition may give as `model`: Claude Code's own aliases. */
export const MODEL_TIERS: readonly string[] = ["haiku", "sonnet", "opus"];

export const delegationSection = section({
  maxAgentDepth: depth({
    default: 4,
    minimum: 0,
    maximum: 8,
    description: "Deepest allowed delegation nesting. 0 disables delegation.",
  }),
  maxScopeAgents: count({
    default: 24,
    minimum: 1,
    maximum: 256,
    description:
      "Most live agents across all depths in one scope (one root owner's tree). With maxAgentDepth 4 and maxConcurrentChildren 8 this is what bounds the tree.",
  }),
  maxTurnsPerAssignment: count({
    default: 0,
    minimum: 0,
    maximum: 100000,
    description:
      "Most agent turns a child may spend on one assignment before the owner is alerted and the child is interrupted. 0 disables the limit.",
  }),
  maxAssignmentWallClockMs: ms({
    default: 0,
    minimum: 0,
    maximum: 604800000,
    description:
      "Longest a child may work on one assignment before the owner is alerted and the child is interrupted. 0 disables the limit.",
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
    description:
      "Let delegate_agent choose a model and thinking level for one assignment; omitting them keeps the definition's model, then the host default. Never project-overridable.",
  }),
  allowedAgentModels: strList({
    default: [],
    description:
      "Models delegate_agent may request, as exact provider/model ids or patterns where `*` matches any run of characters including `/` (`anthropic/*`, `*haiku*`); case-sensitive. Empty allows any model once allowAgentModelOverrides is on. Never project-overridable.",
  }),
  defaultHarness: Type.Unsafe<"pi" | "claude">({
    type: "string",
    enum: ["pi", "claude"],
    default: "pi",
    description:
      "Harness of a definition with `harness: any` when delegate_agent names none. Never project-overridable.",
  }),
  piModelTiers: strList({
    default: [],
    entryNames: MODEL_TIERS,
    description:
      'The pi model each tier word (haiku, sonnet, opus) stands for in a definition with `harness: any`, as entries `tier=provider/id` such as "sonnet=<provider>/<model id>"; the last entry of a tier wins, and a tier without one is refused on pi. Claude Code takes the word itself. Never project-overridable.',
  }),
  contextRetirement: bool({
    default: true,
    description:
      "Refuse to resume agents whose session context is retired, and refuse delegate_agent and resume_agent in a child whose own context is retired.",
    po: true,
  }),
  childrenOutliveOwner: bool({
    default: true,
    description: "Children keep running (outlive_parent) when the owner's terminal closes.",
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
    description:
      "Longest time between interrupt and kill when stopping an agent; it ends early once hc reports the terminal finished or idle after the interrupt.",
  }),
  stopTasksGraceMs: ms({
    default: 10000,
    minimum: 0,
    maximum: 120000,
    description:
      "Time stop and close give a live agent to exit on its own after SIGTERM, before hc kill, so pi-bg can stop its background tasks with their grace. pi-bg's own shutdown needs about 7 s, and hc kill ends the program about 1 s after the call. A healthy agent exits sooner. 0 skips this and kills as before.",
  }),
  stopVerifyTimeoutMs: ms({
    default: 10000,
    minimum: 1000,
    maximum: 120000,
    description:
      "Time stop waits for hc to report the terminal finished after kill before giving up on removing it.",
  }),
  stopMaxRounds: count({
    default: 8,
    minimum: 1,
    maximum: 64,
    description:
      "Most levels one stop (stop_agent or close on result) reaps, top-down, re-reading the subtree after each level so agents started meanwhile are reaped too. When reached, the stop reports what is still live instead of looping.",
  }),
  closeOnResult: bool({
    default: true,
    description:
      "Close a child's terminal, and any descendant still live, once the owner has consumed its result and closeOnResultDelayMs has passed (interrupt, stopGraceMs, kill, remove). Its mailbox, evidence and session file stay, so resume_agent continues a pi agent in a fresh terminal and read_evidence keeps working. False keeps settled children running until stop_agent.",
    po: true,
  }),
  closeOnResultDelayMs: ms({
    default: 0,
    minimum: 0,
    maximum: 600000,
    description:
      "Time a settled child's terminal stays open after the owner consumed its result. A resume_agent call within it closes the terminal at once and continues the session in a fresh one (a settled agent refuses steer and reply). 0 closes at once.",
  }),
  closeOnResultHoldMs: ms({
    default: 300000,
    minimum: 0,
    maximum: 3600000,
    description:
      "Longest a finished child's terminal is held open when it handed back with pi-bg background tasks still running (the tasks would be stopped with the terminal). The close happens once the tasks end or this time has passed, whichever is first, then as closeOnResultDelayMs says. 0 closes without holding. Without pi-bg nothing is held.",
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
