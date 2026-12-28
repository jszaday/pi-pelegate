// A wire-level JSON-RPC server on a Unix socket under os.tmpdir(), for exercising the hc client
// over real node:net sockets. It is not a fake hc (that is test/support/fake-hc.ts): it knows no
// terminals, only scripted handlers per method and raw-line injection.

import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HC_METHODS } from "../../src/backend/hc-methods.ts";

/** Return from a handler to send no reply. */
export const NO_REPLY = Symbol("no reply");

export interface Peer {
  socket: net.Socket;
  subscribed: boolean;
}

export interface Seen {
  /** The request's id, for a test that answers it later with `send`. */
  id: number;
  method: string;
  params: unknown;
  peer: Peer;
}

export type Handler = (params: any, seen: Seen) => unknown;

/** Throw from a handler to send a JSON-RPC error with hc's `data.kind` and `hint`. */
export class Fault extends Error {
  readonly kind: string;
  readonly hint: string | undefined;
  constructor(kind: string, message = kind, hint?: string) {
    super(message);
    this.kind = kind;
    this.hint = hint;
  }
}

export const HELLO_RESULT = {
  generation: 1,
  version: "0.1.23",
  core: { id: "core-1", name: "test" },
  framed: false,
  features: ["events"],
  methods: [...HC_METHODS],
};

export class WireServer {
  readonly socketPath: string;
  readonly seen: Seen[] = [];
  readonly peers = new Set<Peer>();
  readonly #dir: string;
  readonly #server: net.Server;
  readonly #handlers = new Map<string, Handler>();

  private constructor(dir: string, server: net.Server) {
    this.#dir = dir;
    this.#server = server;
    this.socketPath = join(dir, "s.sock");
    this.on("hello", () => HELLO_RESULT);
  }

  static async start(): Promise<WireServer> {
    const dir = mkdtempSync(join(tmpdir(), "pelegate-wire-"));
    const server = net.createServer();
    const self = new WireServer(dir, server);
    server.on("connection", (socket) => self.#accept(socket));
    await new Promise<void>((resolve) => server.listen(self.socketPath, resolve));
    return self;
  }

  on(method: string, handler: Handler): void {
    this.#handlers.set(method, handler);
  }

  count(method: string): number {
    return this.seen.filter((s) => s.method === method).length;
  }

  /** Peers that issued `events.subscribe`. */
  get subscribers(): Peer[] {
    return [...this.peers].filter((p) => p.subscribed);
  }

  send(peer: Peer, message: unknown): void {
    peer.socket.write(`${JSON.stringify(message)}\n`);
  }

  notify(peer: Peer, method: string, params: unknown): void {
    this.send(peer, { jsonrpc: "2.0", method, params });
  }

  raw(peer: Peer, text: string): void {
    peer.socket.write(text);
  }

  dropAll(): void {
    for (const p of this.peers) p.socket.destroy();
  }

  async stop(): Promise<void> {
    this.dropAll();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    rmSync(this.#dir, { recursive: true, force: true });
  }

  #accept(socket: net.Socket): void {
    const peer: Peer = { socket, subscribed: false };
    this.peers.add(peer);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("close", () => this.peers.delete(peer));
    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        this.#handle(peer, JSON.parse(line));
      }
    });
  }

  #handle(peer: Peer, req: { id: number; method: string; params: unknown }): void {
    const seen: Seen = { id: req.id, method: req.method, params: req.params, peer };
    this.seen.push(seen);
    if (req.method === "events.subscribe") peer.subscribed = true;
    const handler = this.#handlers.get(req.method);
    try {
      if (!handler) throw new Fault("unavailable", `no handler for ${req.method}`);
      const result = handler(req.params, seen);
      if (result === NO_REPLY) return;
      this.send(peer, { jsonrpc: "2.0", id: req.id, result });
    } catch (err) {
      if (!(err instanceof Fault)) throw err;
      this.send(peer, {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message: err.message, data: { kind: err.kind, hint: err.hint } },
      });
    }
  }
}

/** Yield to the event loop until `predicate` holds; fails after `turns` turns instead of hanging. */
export async function until(
  predicate: () => boolean,
  what = "condition",
  turns = 2000,
): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** True when `p` has settled after the event loop has had a few turns. */
export async function settled(p: Promise<unknown>, turns = 50): Promise<boolean> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < turns && !done; i++) await new Promise((resolve) => setImmediate(resolve));
  return done;
}
