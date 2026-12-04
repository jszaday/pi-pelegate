import { ms, section } from "../fields.ts";

export const lockSection = section({
  assignmentWaitMs: ms({
    default: 30000,
    minimum: 0,
    maximum: 600000,
    description: "How long to wait for a busy managed-assignment lock before giving up.",
  }),
  assignmentPollMs: ms({
    default: 10,
    minimum: 1,
    maximum: 5000,
    description: "Delay between attempts to claim a busy managed-assignment lock.",
  }),
});
