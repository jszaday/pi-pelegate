import { Type } from "typebox";
import { bool, cols, count, ms, rows, section } from "../fields.ts";

/** What the status widget shows of each agent tree's usage (`ui.usageDisplay`). */
export const USAGE_DISPLAYS = ["cost", "tokens", "both", "off"] as const;
export type UsageDisplay = (typeof USAGE_DISPLAYS)[number];

/** Herdsman's fixed row-cap layout for the status widgets; not user-tunable, so not schema keys. */
export const UI_LAYOUT = {
  /** Lines the cap always reserves: the header and the "… more" line. */
  capFrameRows: 2,
  /** From this cap, two agent rows are kept ahead of extra header lines. */
  capKeepTwoFrom: 5,
  /** From this cap, one agent row is kept. */
  capKeepOneFrom: 4,
  keptTwo: 2,
  /** Index offset (from the end) of the breadcrumb segment before the current one. */
  penultimateFromEnd: 2,
  /** Background task ids the status widget's task cell names before `+N`. */
  taskCellIds: 2,
} as const;

export const uiSection = section({
  statusWidgetMaxRows: rows({
    default: 8,
    minimum: 0,
    maximum: 64,
    description: "Most rows of the status widget. 0 hides it.",
    po: true,
  }),
  presentationMinIntervalMs: ms({
    default: 2000,
    minimum: 100,
    maximum: 60000,
    description:
      "Interval at which a working child republishes its model, thinking level and context use to its agent state, for the owner's status rows.",
  }),
  redrawCoalesceMs: ms({
    default: 100,
    minimum: 0,
    maximum: 5000,
    description:
      "Coalescing window for status widget redraws. A change after a quiet window redraws at once; further changes inside the window are drawn together at its end.",
  }),
  spinnerFrameMs: ms({
    default: 120,
    minimum: 40,
    maximum: 1000,
    description:
      "Interval between spinner frames in the status widget. The animation redraws only the spinner and elapsed times, and runs only while a row is working or starting.",
  }),
  statusReloadCoalesceMs: ms({
    default: 50,
    minimum: 0,
    maximum: 5000,
    description:
      "Delay before the status tracker re-reads mailboxes after a mailbox change, so a burst of writes costs one read.",
  }),
  showFinishedAgents: bool({
    default: false,
    description:
      "Show finished agents (settled or exited, result acknowledged by the owner) in the status widget and list_agents. When false they are hidden after finishedRowLingerMs; list_agents include_finished shows them anyway.",
    po: true,
  }),
  finishedRowLingerMs: ms({
    default: 0,
    minimum: 0,
    maximum: 3600000,
    description:
      "Time a finished agent stays in the status widget and list_agents after its last state change, before it is hidden. 0 hides it as soon as its result is acknowledged.",
  }),
  usageDisplay: Type.Unsafe<UsageDisplay>({
    type: "string",
    enum: [...USAGE_DISPLAYS],
    default: "cost",
    description:
      'Usage shown per status widget row (the agent and its descendants) and for the whole tree in the header, formatted like pi\'s footer: "cost" ($0.157), "tokens" (↑8 ↓769 R51k W26k: input, output, cache read, cache write), "both", or "off". Agents that publish no usage show nothing.',
  }),
  statusLineMaxAgents: count({
    default: 6,
    minimum: 0,
    maximum: 64,
    description:
      "Most agents `pelegate status-line` names in Claude Code's status line; fewer when the terminal is narrow. The others are counted by state. 0 shows the counts alone.",
  }),
  statusLineWriteMs: ms({
    default: 1000,
    minimum: 100,
    maximum: 60000,
    description:
      "Least time between two writes of the file `pelegate status-line` reads. A Claude Code owner writes it when an agent's state changes; the first change after a quiet time is written at once.",
  }),
  statusLineRefreshMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 600000,
    description:
      "Interval at which a Claude Code owner with agents renews the time of the file `pelegate status-line` reads, or statusLineWriteMs if that is longer. A file three intervals old is taken for one a killed server left, and is not shown.",
  }),
  taskMaxChars: count({
    default: 80,
    minimum: 8,
    maximum: 1000,
    description: "Longest task text kept in a status widget row before it is cut with an ellipsis.",
  }),
  minTaskCols: cols({
    default: 16,
    minimum: 1,
    maximum: 200,
    description:
      "Narrowest column worth giving the task text in a status widget row; below it the row drops the task.",
  }),
});
