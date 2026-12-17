import { bytes, ms, section } from "../fields.ts";

export const approvalSection = section({
  waitMs: ms({
    default: 600000,
    minimum: 1000,
    maximum: 3600000,
    description:
      "How long a child holds a tool call for the owner's decision (an approval-gated tool, see approvalTools in an agent definition). When it passes with no answer the call is denied, the child is told and the owner gets a notice; the child is never killed.",
  }),
  argsMaxBytes: bytes({
    default: 16384,
    minimum: 256,
    maximum: 262144,
    description:
      "Largest argument payload (as JSON) of a gated tool call that is routed to the owner. A larger call is denied at once with the cause, so the owner never approves arguments it could not see. Plus a 2 KiB record reserve it must not exceed mailbox.payloadLimitBytes.",
  }),
});
