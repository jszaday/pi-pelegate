// Every message kind. A new kind is one file plus one line here (design section 2.3).
// The peer kind (peer-message.ts) is added by the lead when T6.1 lands.

import { ask } from "./ask.ts";
import type { AnyKindDef } from "./contract.ts";
import { interrupt } from "./interrupt.ts";
import { ownerMessage } from "./owner-message.ts";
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
  result,
];
