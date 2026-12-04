import { ms, rows, section } from "../fields.ts";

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
});
