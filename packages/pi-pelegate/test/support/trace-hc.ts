// Two additions to the root world for the trace tests. `traced` runs the recorders on its clock.
// `traceHc` is the root world's hc behind the real hc client: each process gets a client over a
// socket, and the socket's server asks the world's FakeHc. As hc does, it answers the requests of one
// connection in their order, so a call that is slow holds up those behind it. A test holds one kind of
// call with `hold` and lets it go on with the returned function. The event stream stays the fake's own.

import { join } from "node:path";
import type { HcBackend, HcReadParams } from "@jszaday/pelegate/ports/hc";
import { createHcClient } from "@jszaday/pelegate/backend/hc-client";
import {
  Fault,
  HELLO_RESULT,
  NO_REPLY,
  WireServer,
  type Peer,
} from "@jszaday/pelegate/testing/rpc-server";
import type { TraceSink } from "@jszaday/pelegate/ports/trace";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { traceDirectories } from "@jszaday/pelegate/store/trace-files";
import { readTraceDirectory } from "@jszaday/pelegate/store/trace-read";
import type { RootWorld } from "./root-world.ts";

export interface TraceHc {
  server: WireServer;
  /** Holds the answers to `method` from now on, until the returned function is called. */
  hold(method: string): () => void;
}

export async function traceHc(
  t: { after(fn: () => unknown): void },
  world: RootWorld,
): Promise<TraceHc> {
  const server = await WireServer.start();
  t.after(() => server.stop());
  const held = new Map<string, Promise<void>>();
  const releases = new Set<() => void>();
  // A test that failed while it held a call must not hang in its shutdown.
  const shutdownAll = world.shutdownAll.bind(world);
  world.shutdownAll = () => {
    for (const release of releases) release();
    return shutdownAll();
  };
  const queues = new WeakMap<Peer, Promise<void>>();
  const answer = (method: string, ask: (params: any) => Promise<unknown>) =>
    server.on(method, (params, { id, peer }) => {
      const before = queues.get(peer) ?? Promise.resolve();
      const reply = async () => {
        await before;
        await held.get(method);
        const message = await ask(params).then(
          (result) => ({ result }),
          ({ kind, message }) => ({ error: { code: -32000, message, data: { kind } } }),
        );
        server.send(peer, { jsonrpc: "2.0", id, ...message });
      };
      queues.set(peer, reply());
      return NO_REPLY;
    });
  const { hc } = world;
  server.on("hello", () => HELLO_RESULT);
  answer("server.status", () => hc.serverStatus());
  answer("terminal.run", (p) => hc.run(p));
  answer("terminal.get", async (p) => {
    const found = await hc.get(p.terminal);
    if (!found) throw new Fault("not_found");
    return found;
  });
  answer("terminal.list", (p) => hc.list(p));
  answer("terminal.kill", (p) => hc.kill(p.terminal));
  answer("terminal.rm", (p) => hc.rm(p.terminal));
  answer("terminal.label", (p) => hc.label(p.terminal, p.labels));
  answer("terminal.read", ({ terminal, caller: _caller, ...rest }) =>
    hc.read(terminal, rest as HcReadParams),
  );
  answer("terminal.interrupt", ({ terminal, ...rest }) => hc.interrupt(terminal, rest));

  const original = world.deps.bind(world);
  world.deps = (...args) => {
    const deps = original(...args);
    const view = deps.hcClient;
    deps.hcClient = (input) => {
      const events = view(input);
      const client: HcBackend = createHcClient({
        endpoint: { ...input.endpoint, socketPath: server.socketPath },
        env: deps.env,
        clock: deps.clock,
        settings: input.settings.hc,
        logger: input.logger,
        ...(input.trace ? { trace: input.trace } : {}),
      });
      const close = client.close.bind(client);
      client.subscribe = (filter, onItem) => events.subscribe(filter, onItem);
      client.close = async () => {
        await events.close();
        await close();
      };
      return client;
    };
    return deps;
  };
  return {
    server,
    hold(method) {
      let resolveHeld!: () => void;
      held.set(method, new Promise<void>((resolve) => (resolveHeld = resolve)));
      const release = () => {
        held.delete(method);
        resolveHeld();
      };
      releases.add(release);
      return release;
    },
  };
}

/** Runs the recorders on the world's clock, and collects the sink that each hc client gets. */
export function traced(world: RootWorld) {
  const started = world.clock.now();
  const sinks: (TraceSink | undefined)[] = [];
  const original = world.deps.bind(world);
  world.deps = (...args) => {
    const deps = original(...args);
    const { hcClient } = deps;
    return {
      ...deps,
      traceClock: {
        monotonicUs: () => (world.clock.now() - started + 1) * 1000,
        uptimeMs: () => 0,
      },
      hcClient: (input) => {
        sinks.push(input.trace);
        return hcClient(input);
      },
    };
  };
  const dataRoot = join(world.agentDir, "pelegate");
  const { root, live } = traceDirectories(dataRoot);
  const files = () => readTraceDirectory({ dir: live, settings: () => DEFAULTS }).files;
  return { sinks, root, live, files };
}
