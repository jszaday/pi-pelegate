// Pure output formatting for the CLI: JSON (default) or human text. Errors always state the cause
// and the action, as the extension's service errors do.

import type { OwnerNotice } from "../ports/runtime.ts";
import type {
  Outcome,
  PeerInfo,
  PeerListing,
  PeerMessageReceipt,
  ServiceError,
} from "../ports/services.ts";
import type { OutputMode } from "./args.ts";

export interface WhoamiInfo {
  peerId: string;
  name: string;
  terminalId?: string;
  cwd: string;
  agentDir: string;
  socketPath: string;
}

export interface Rendered {
  stdout?: string;
  stderr?: string;
}

const json = (value: unknown): string => JSON.stringify(value, null, "  ");

export function errorText(error: ServiceError): string {
  return `${error.message}\nAction: ${error.action}\n(code: ${error.code})`;
}

const peerLine = (p: PeerInfo): string =>
  `${JSON.stringify(p.name)}: session ${p.sessionId}, cwd ${p.cwd}, terminal ${p.terminalId}` +
  (p.machine === undefined ? "" : `, on machine ${JSON.stringify(p.machine)} (cannot be messaged)`);

export function renderWhoami(info: WhoamiInfo, mode: OutputMode): Rendered {
  if (mode === "json") return { stdout: json(info) };
  const lines = [
    `Peer id: ${info.peerId}`,
    `Name: ${info.name}`,
    `Terminal: ${info.terminalId ?? "none (not running inside hc; peers are unavailable)"}`,
    `Working directory: ${info.cwd}`,
    `Agent directory: ${info.agentDir}`,
    `hc socket: ${info.socketPath}`,
  ];
  return { stdout: lines.join("\n") };
}

/** A service outcome: JSON carries it whole on stdout; text splits value and error. */
export function renderOutcome<V>(
  outcome: Outcome<V>,
  mode: OutputMode,
  text: (value: V) => string,
): Rendered {
  if (mode === "json") return { stdout: json(outcome) };
  return outcome.ok ? { stdout: text(outcome.value) } : { stderr: errorText(outcome.error) };
}

export const peersText = (r: PeerListing): string =>
  [
    ...(r.peers.length === 0
      ? ["No other peer sessions are running. Only pi sessions with pelegate inside hc are listed."]
      : [`Peer sessions (${r.peers.length}):`, ...r.peers.map((p) => `- ${peerLine(p)}`)]),
    ...(r.disconnected.length === 0
      ? []
      : [
          `Machines not connected, so their peers are not listed: ${r.disconnected.map((m) => `${JSON.stringify(m.name)} (${m.state})`).join(", ")}.`,
        ]),
  ].join("\n");

export const receiptText = (r: PeerMessageReceipt): string =>
  `Sent to ${peerLine(r.peer)} (record ${r.recordId}).`;

/** The delivered notice: the envelope text as is in text mode, with its metadata in JSON mode. */
export function renderNotice(notice: OwnerNotice, mode: OutputMode): Rendered {
  if (mode === "text") return { stdout: notice.content };
  return {
    stdout: json({
      kind: notice.kind,
      ...(notice.from !== undefined ? { from: notice.from } : {}),
      content: notice.content,
      ...(notice.details !== undefined ? { details: notice.details } : {}),
    }),
  };
}
