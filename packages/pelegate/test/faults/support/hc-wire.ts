// Wire-level rig for the hc transport fault tests: a real hc client over a real unix socket, a
// fake clock, and `Core`, a second server that can be started on the path of one that went away
// (a restarted core, a replaced socket file).

import { once } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHcClient, type HcClientDeps } from "../../../src/backend/hc-client.ts";
import { HC_METHODS } from "../../../src/backend/hc-methods.ts";
import { isHcError } from "../../../src/backend/hc-rpc.ts";
import type { HcBackend, HcStreamItem } from "../../../src/ports/hc.ts";
import type { Logger } from "../../../src/ports/runtime.ts";
import { DEFAULTS } from "../../../src/settings/schema.ts";
import { FakeClock } from "../../support/fake-clock.ts";
import { until, WireServer } from "../../support/rpc-server.ts";

export type HcSettingsPatch = Partial<HcClientDeps["settings"]>;

export interface WireRig {
  clock: FakeClock;
  client: HcBackend;
  warnings: string[];
  done(): Promise<void>;
}

/** A client for `socketPath` on a fake clock. Settings default to the shipped ones. */
export function clientAt(socketPath: string, settings: HcSettingsPatch = {}): WireRig {
  const clock = new FakeClock();
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (m) => void warnings.push(m),
    error() {},
  };
  const client = createHcClient({
    endpoint: { socketPath, source: "setting" },
    env: { PELEGATE_TEST: "1" },
    clock,
    settings: { ...DEFAULTS.hc, ...settings },
    logger,
  });
  return { clock, client, warnings, done: () => client.close() };
}

/** A `WireServer` plus a client on its socket. */
export async function serverRig(settings: HcSettingsPatch = {}) {
  const server = await WireServer.start();
  const rig = clientAt(server.socketPath, settings);
  return {
    server,
    ...rig,
    done: async () => {
      await rig.client.close();
      await server.stop();
    },
  };
}

/** Wait until the earliest fake-clock timer is a backoff of exactly `ms` from now. */
export const waitBackoff = (clock: FakeClock, ms: number) =>
  until(() => clock.nextDue() === clock.now() + ms, `a ${ms} ms backoff timer`);

/** A temp directory removed by `cleanup`. */
export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-hcfault-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Leave a Unix socket on disk without a listener so connect fails with ECONNREFUSED. */
export async function staleSocketFile(path: string): Promise<void> {
  const server = net.createServer();
  const originalPath = `${path}.live`;
  server.listen(originalPath);
  await once(server, "listening");
  try {
    // Node removes the original path when the server closes.
    renameSync(originalPath, path);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export const kindOf = (e: unknown) => (isHcError(e) ? e.kind : "not-an-HcError");

export const snapshotResult = (seq: number, addresses: string[] = []) => ({
  seq,
  terminals: addresses.map((address) => ({
    address,
    labels: {},
    argv: [],
    cwd: "/",
    state: "live",
    created_ms: 0,
  })),
});

/**
 * A minimal core listening on `socketPath` (its directory is created when missing): answers hello
 * with `coreId`, `events.subscribe` with a snapshot of `terminals`, and counts every method.
 */
export class Core {
  readonly counts = new Map<string, number>();
  readonly #server: net.Server;
  readonly #sockets = new Set<net.Socket>();

  private constructor(server: net.Server) {
    this.#server = server;
  }

  static async start(socketPath: string, coreId: string, terminals: string[] = []): Promise<Core> {
    mkdirSync(dirname(socketPath), { recursive: true });
    const core = new Core(net.createServer());
    core.#server.on("connection", (socket) => core.#accept(socket, coreId, terminals));
    await new Promise<void>((resolve) => core.#server.listen(socketPath, resolve));
    return core;
  }

  count(method: string): number {
    return this.counts.get(method) ?? 0;
  }

  async stop(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #accept(socket: net.Socket, coreId: string, terminals: string[]): void {
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("close", () => this.#sockets.delete(socket));
    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const req = JSON.parse(buf.slice(0, nl)) as { id: number; method: string };
        buf = buf.slice(nl + 1);
        this.counts.set(req.method, this.count(req.method) + 1);
        const result =
          req.method === "hello"
            ? {
                generation: 1,
                version: "0.1.23",
                core: { id: coreId, name: "test" },
                framed: false,
                features: ["events"],
                methods: [...HC_METHODS],
              }
            : req.method === "events.subscribe"
              ? snapshotResult(1, terminals)
              : {};
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
      }
    });
  }
}

/**
 * Records every `data` chunk any socket in this process emits, as a string, until `stop` is called.
 * Lets a test assert that a reply really arrived in separate reads (the kernel may coalesce two
 * back-to-back writes into one) instead of assuming it.
 */
export function spyDataChunks(): { chunks: string[]; stop(): void } {
  const chunks: string[] = [];
  const proto = net.Socket.prototype;
  const real = proto.emit;
  proto.emit = function (this: net.Socket, event: string | symbol, ...args: unknown[]) {
    if (event === "data") chunks.push(String(args[0]));
    return real.apply(this, [event, ...args] as Parameters<typeof real>);
  } as typeof proto.emit;
  return {
    chunks,
    stop: () => {
      proto.emit = real;
    },
  };
}

/** Collect a subscription's items. */
export function collect(client: HcBackend, filter = {}) {
  const items: HcStreamItem[] = [];
  const sub = client.subscribe(filter, (i) => items.push(i));
  return { items, close: () => sub.close() };
}
