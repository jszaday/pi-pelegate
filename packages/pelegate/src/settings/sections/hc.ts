import { bytes, cols, ms, multiplier, rows, section, str } from "../fields.ts";

export const hcSection = section({
  socketPath: str({
    default: "",
    description:
      "Unix socket of the herdr-core server. Empty means resolve from HC_SOCKET, HC_TERMINAL_SOCKET, then the default session path.",
  }),
  callTimeoutMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 300000,
    description: "Time to wait for one hc RPC reply before failing the call.",
  }),
  connectTimeoutMs: ms({
    default: 5000,
    minimum: 100,
    maximum: 60000,
    description: "Time to wait for the hc socket to accept a connection.",
  }),
  eventReconnectMs: ms({
    default: 1000,
    minimum: 100,
    maximum: 60000,
    description: "First delay before reconnecting the hc event connection.",
  }),
  eventReconnectMaxMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 600000,
    description: "Cap of the exponential reconnect backoff. Must be at least eventReconnectMs.",
  }),
  eventReconnectBackoffFactor: multiplier({
    default: 2,
    minimum: 1,
    maximum: 10,
    description:
      "Factor the event reconnect delay grows by after each failed attempt, starting at eventReconnectMs and capped at eventReconnectMaxMs. 1 keeps the delay constant.",
  }),
  heartbeatGraceMs: ms({
    default: 45000,
    minimum: 16000,
    maximum: 600000,
    description:
      "Silence on the event connection after which it is considered dead. Must exceed hc's 15 s heartbeat interval.",
  }),
  maxLineBytes: bytes({
    default: 1048576,
    minimum: 65536,
    maximum: 16777216,
    description: "Largest single JSON-RPC line accepted from hc before the connection is dropped.",
  }),
  terminalCols: cols({
    default: 200,
    minimum: 40,
    maximum: 1000,
    description: "Width requested for terminals started through hc.",
  }),
  terminalRows: rows({
    default: 120,
    minimum: 10,
    maximum: 1000,
    description: "Height requested for terminals started through hc.",
  }),
});
