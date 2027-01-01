// Owner tools, registered by adapters/pi-tools.ts. The lead adds every line at integration
// (amendment A6); a tool task exports its ToolDef and ships an isolated registration test.

import type { ToolDef } from "../ports/tool.ts";
import { answerToolCall } from "./answer-tool-call.ts";
import { deferAgent } from "./defer-agent.ts";
import { delegateAgent } from "./delegate-agent.ts";
import { inspectAgent } from "./inspect-agent.ts";
import { interruptAgent } from "./interrupt-agent.ts";
import { listAgents } from "./list-agents.ts";
import { listPeers } from "./list-peers.ts";
import { messagePeer } from "./message-peer.ts";
import { readAgentTranscript } from "./read-agent-transcript.ts";
import { readEvidence } from "./read-evidence.ts";
import { replyAgent } from "./reply-agent.ts";
import { resumeAgent } from "./resume-agent.ts";
import { steerAgent } from "./steer-agent.ts";
import { stopAgent } from "./stop-agent.ts";

export const TOOLS: readonly ToolDef[] = [
  delegateAgent,
  resumeAgent,
  steerAgent,
  interruptAgent,
  replyAgent,
  answerToolCall,
  deferAgent,
  stopAgent,
  inspectAgent,
  readAgentTranscript,
  readEvidence,
  listAgents,
  listPeers,
  messagePeer,
];
