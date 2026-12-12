// The client half of the owner-tool socket (issue #98): connects to the socket, writes one request
// line and reads one response line. It never retries: a tool call has effects, and a call that died
// midway may have run. It waits as long as the owner takes (`delegate_agent` can take seconds) and
// fails only when the connection itself ends, never on a clock.

import { connect } from "node:net";
import {
  encodeLine,
  MAX_RESPONSE_BYTES,
  parseResponse,
  ToolTransportError,
  type ToolRequest,
  type ToolResponse,
  type TransportFailure,
} from "./tool-protocol.ts";

const FAILURES: Readonly<Record<string, TransportFailure>> = {
  ENOENT: "not_found",
  ENOTDIR: "not_found",
  ECONNREFUSED: "refused",
  EACCES: "denied",
  EPERM: "denied",
};

/** Sends `request` to the server at `socketPath` and returns its response; throws `ToolTransportError`. */
export function callToolSocket(socketPath: string, request: ToolRequest): Promise<ToolResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      finish();
    };
    const fail = (failure: TransportFailure, message: string): void =>
      settle(() => reject(new ToolTransportError(failure, message)));
    socket.on("connect", () => socket.write(encodeLine(request)));
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      const joined = Buffer.concat(chunks);
      const newline = joined.indexOf(0x0a); // pelegate-protocol: newline byte ends a message
      if (newline >= 0) {
        const response = parseResponse(joined.subarray(0, newline).toString("utf8"));
        if (response === undefined) fail("protocol", "the owner's reply is not a valid response");
        else settle(() => resolve(response));
      } else if (size > MAX_RESPONSE_BYTES)
        fail("protocol", "the owner's reply exceeds the size bound");
    });
    socket.on("error", (error: NodeJS.ErrnoException) =>
      fail(FAILURES[error.code ?? ""] ?? "other", error.message),
    );
    socket.on("close", () => fail("closed", "the owner closed the connection before it answered"));
  });
}
