import { cols, count, ms, rows, section } from "../fields.ts";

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
    description: "Smallest interval between status redraws.",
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
