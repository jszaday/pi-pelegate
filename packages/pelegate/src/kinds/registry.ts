// Every message kind. A new kind is one file plus one line here (design section 2.3).

import { approvalAnswer } from "./approval-answer.ts";
import { approvalRequest } from "./approval-request.ts";
import { ask } from "./ask.ts";
import type { AnyKindDef } from "./contract.ts";
import { interrupt } from "./interrupt.ts";
import { ownerMessage } from "./owner-message.ts";
import { peerMessage } from "./peer-message.ts";
import { reply } from "./reply.ts";
import { request } from "./request.ts";
import { result } from "./result.ts";
import { steer } from "./steer.ts";

export const KINDS: readonly AnyKindDef[] = [
  request,
  steer,
  interrupt,
  reply,
  ask,
  ownerMessage,
  approvalRequest,
  approvalAnswer,
  result,
  peerMessage,
];
