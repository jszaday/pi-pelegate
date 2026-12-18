import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DEFAULTS } from "../settings/schema.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { Fault, NO_REPLY, settled, until, WireServer } from "../../test/support/rpc-server.ts";
import type { HcError } from "../ports/hc.ts";
import {
  checkTestSocketGuard,
  connectHc,
  hcError,
  isHcError,
  rpcErrorToHcError,
  type HcRpcDeps,
} from "./hc-rpc.ts";

let server: WireServer;
before(async () => {
  server = await WireServer.start();
});
after(async () => {
  await server.stop();
});

function deps(over: Partial<HcRpcDeps["settings"]> = {}, clock = new FakeClock()): HcRpcDeps {
  const { callTimeoutMs, connectTimeoutMs, maxLineBytes } = DEFAULTS.hc;
  return { clock, env: {}, settings: { callTimeoutMs, connectTimeoutMs, maxLineBytes, ...over } };
}

const kindOf = (e: unknown) => (isHcError(e) ? e.kind : "not-an-HcError");

test("replies are correlated by id even when they arrive out of order", async () => {
  server.on("terminal.get", () => NO_REPLY);
  const conn = await connectHc(server.socketPath, deps());
  const peerSeen = server.seen.length;
  const a = conn.call("terminal.get", { terminal: "t1" });
  const b = conn.call("terminal.get", { terminal: "t2" });
  await until(() => server.seen.length === peerSeen + 2, "two requests");
  const peer = server.seen[peerSeen]!.peer;
  // Ids are issued 1, 2 per connection; answer 2 first.
  server.send(peer, { jsonrpc: "2.0", id: 2, result: { address: "t2" } });
  server.send(peer, { jsonrpc: "2.0", id: 1, result: { address: "t1" } });
  deepEqual(((await a) as any).address, "t1");
  deepEqual(((await b) as any).address, "t2");
  await conn.close();
});

test("a reply that arrives after the call timed out is ignored", async () => {
  const clock = new FakeClock();
  const conn = await connectHc(server.socketPath, deps({}, clock));
  server.on("terminal.get", () => NO_REPLY);
  const before = server.seen.length;
  const p = conn.call("terminal.get", { terminal: "t1" });
  const failure = rejects(p, (e: unknown) => kindOf(e) === "timeout");
  await until(() => server.seen.length > before, "request");
  clock.advance(DEFAULTS.hc.callTimeoutMs);
  await failure;
  const peer = server.seen[before]!.peer;
  server.send(peer, { jsonrpc: "2.0", id: 1, result: {} }); // late
  server.on("server.status", () => ({ pid: 7 }));
  deepEqual(((await conn.call("server.status", {})) as any).pid, 7);
  await conn.close();
});

test("call timeout comes from hc.callTimeoutMs on the Clock, not real time", async () => {
  const clock = new FakeClock();
  const conn = await connectHc(server.socketPath, deps({ callTimeoutMs: 5000 }, clock));
  server.on("terminal.get", () => NO_REPLY);
  const p = conn.call("terminal.get", { terminal: "t1" });
  const failure = rejects(p, (e: unknown) => {
    const err = e as HcError;
    return (
      err.kind === "timeout" &&
      err.method === "terminal.get" &&
      /hc\.callTimeoutMs/.test(err.message)
    );
  });
  await until(() => server.count("terminal.get") > 0, "request");
  clock.advance(4999);
  equal(await settled(p), false, "not yet at 4999 ms");
  clock.advance(1);
  await failure;
  await conn.close();
});

test("AbortSignal rejects with kind aborted, and a pre-aborted signal sends nothing", async () => {
  const conn = await connectHc(server.socketPath, deps());
  server.on("terminal.get", () => NO_REPLY);
  const ac = new AbortController();
  const p = conn.call("terminal.get", { terminal: "t1" }, { signal: ac.signal });
  const failure = rejects(p, (e: unknown) => kindOf(e) === "aborted");
  await until(() => server.count("terminal.get") > 0, "request");
  ac.abort();
  await failure;
  const sent = server.seen.length;
  const pre = new AbortController();
  pre.abort();
  await rejects(
    conn.call("terminal.get", { terminal: "t1" }, { signal: pre.signal }),
    (e: unknown) => kindOf(e) === "aborted",
  );
  await settled(Promise.resolve());
  equal(server.seen.length, sent);
  await conn.close();
});

test("hc error data.kind maps to HcError with method and hint", async () => {
  const conn = await connectHc(server.socketPath, deps());
  server.on("terminal.rm", () => {
    throw new Fault("live", "terminal is live", "kill it first");
  });
  await rejects(conn.call("terminal.rm", { terminal: "t1" }), (e: unknown) => {
    const err = e as HcError;
    return (
      err.name === "HcError" &&
      err instanceof Error &&
      err.kind === "live" &&
      err.method === "terminal.rm" &&
      err.hint === "kill it first" &&
      /terminal is live/.test(err.message) &&
      /kill it first/.test(err.message)
    );
  });
  await conn.close();
});

test("rpcErrorToHcError: every known kind maps to itself, unknown kinds to internal with the raw kind", () => {
  for (const kind of [
    "not_found",
    "live",
    "finished",
    "invalid_params",
    "unavailable",
    "spawn_failed",
    "name_taken",
    "unsupported_generation",
    "needs_framed",
    "needs_update",
    "internal",
    "io",
  ]) {
    equal(rpcErrorToHcError("terminal.get", { message: "m", data: { kind } }).kind, kind);
  }
  const odd = rpcErrorToHcError("terminal.run", {
    message: "no such machine",
    data: { kind: "machine_unknown" },
  });
  equal(odd.kind, "internal");
  ok(/machine_unknown/.test(odd.message));
  // An error with no data at all still yields a usable HcError.
  const bare = rpcErrorToHcError("terminal.get", { code: -32000, message: "x" });
  equal(bare.kind, "internal");
  equal(bare.name, "HcError");
});

test("a line over hc.maxLineBytes drops the connection with a protocol error", async () => {
  const limit = 1024;
  const conn = await connectHc(server.socketPath, deps({ maxLineBytes: limit }));
  server.on("terminal.get", (_p, seen) => {
    server.send(seen.peer, { jsonrpc: "2.0", id: 1, result: { text: "x".repeat(limit * 2) } });
    return NO_REPLY;
  });
  await rejects(conn.call("terminal.get", { terminal: "t1" }), (e: unknown) => {
    const err = e as HcError;
    return (
      err.kind === "protocol" &&
      /hc\.maxLineBytes \(1024 bytes\)/.test(err.message) &&
      /raise/.test(err.message)
    );
  });
  equal(conn.closed, true);
  await rejects(
    conn.call("terminal.get", { terminal: "t1" }),
    (e: unknown) => kindOf(e) === "protocol",
  );
});

test("an oversized line still arriving without a newline is cut off too", async () => {
  const limit = 1024;
  const known = new Set(server.peers);
  const conn = await connectHc(server.socketPath, deps({ maxLineBytes: limit }));
  const closed = new Promise<HcError>((res) => conn.onClose(res));
  await until(() => [...server.peers].some((p) => !known.has(p)), "the new peer");
  const peer = [...server.peers].find((p) => !known.has(p))!;
  server.raw(peer, "x".repeat(limit * 2));
  equal((await closed).kind, "protocol");
});

test("negative control: a line just under the limit is accepted", async () => {
  const limit = 1024;
  const conn = await connectHc(server.socketPath, deps({ maxLineBytes: limit }));
  server.on("terminal.get", () => ({ text: "x".repeat(limit / 2) }));
  equal(((await conn.call("terminal.get", { terminal: "t1" })) as any).text.length, limit / 2);
  await conn.close();
});

test("a malformed line drops the connection and rejects pending calls", async () => {
  const conn = await connectHc(server.socketPath, deps());
  server.on("terminal.get", (_p, seen) => {
    server.raw(seen.peer, "not json\n");
    return NO_REPLY;
  });
  await rejects(
    conn.call("terminal.get", { terminal: "t1" }),
    (e: unknown) => kindOf(e) === "protocol",
  );
});

test("notifications reach the listener; the server dropping the socket rejects pending calls with closed", async () => {
  const conn = await connectHc(server.socketPath, deps());
  const got: Array<[string, unknown]> = [];
  conn.onNotification((m, p) => got.push([m, p]));
  server.on("terminal.get", (_p, seen) => {
    server.notify(seen.peer, "heartbeat", { seq: 3 });
    seen.peer.socket.destroy();
    return NO_REPLY;
  });
  await rejects(
    conn.call("terminal.get", { terminal: "t1" }),
    (e: unknown) => kindOf(e) === "closed",
  );
  deepEqual(got, [["heartbeat", { seq: 3 }]]);
  equal(conn.closed, true);
});

test("connect failure names the socket and the action", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-nosock-"));
  try {
    await rejects(connectHc(join(dir, "none.sock"), deps()), (e: unknown) => {
      const err = e as HcError;
      return (
        err.kind === "connect" &&
        /none\.sock/.test(err.message) &&
        /hc server start/.test(err.message)
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connect timeout fires from hc.connectTimeoutMs on the Clock; without it the connect succeeds", async () => {
  const clock = new FakeClock();
  const p = connectHc(server.socketPath, deps({ connectTimeoutMs: 100 }, clock));
  const failure = rejects(
    p,
    (e: unknown) => kindOf(e) === "connect" && /connectTimeoutMs/.test((e as Error).message),
  );
  clock.advance(100); // before any socket event can run
  await failure;
  const fine = await connectHc(server.socketPath, deps({ connectTimeoutMs: 100 }, new FakeClock()));
  equal(fine.closed, false);
  await fine.close();
});

test("a pre-aborted connect rejects with kind aborted", async () => {
  const ac = new AbortController();
  ac.abort();
  await rejects(
    connectHc(server.socketPath, deps(), ac.signal),
    (e: unknown) => kindOf(e) === "aborted",
  );
});

test("A2: with PELEGATE_TEST=1 a socket outside os.tmpdir() is refused before any connect", async () => {
  const d = { ...deps(), env: { PELEGATE_TEST: "1" } };
  for (const path of [
    "/run/user/1000/herdr-core/default.sock",
    "/tmp/../run/user/1000/herdr-core/default.sock",
  ]) {
    await rejects(connectHc(path, d), (e: unknown) => {
      const err = e as HcError;
      return (
        err.kind === "guard" && /PELEGATE_TEST=1/.test(err.message) && /temp/.test(err.message)
      );
    });
  }
  // A temp-dir socket is allowed.
  const conn = await connectHc(server.socketPath, d);
  await conn.close();
});

test("A2 negative control: without PELEGATE_TEST=1 the same path passes the guard", () => {
  const path = "/run/user/1000/herdr-core/default.sock";
  equal(checkTestSocketGuard({ PELEGATE_TEST: "1" }, path)?.kind, "guard");
  equal(checkTestSocketGuard({}, path), undefined);
  equal(checkTestSocketGuard({ PELEGATE_TEST: "0" }, path), undefined);
});

test("A2: a symlinked temp root allows sockets under its real path and still refuses others (#248)", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pelegate-guard-")));
  try {
    // The macOS shape: the temp root is a link (/tmp) whose target (/private/tmp) is where
    // socket paths resolve to.
    const real = join(base, "private", "tmp");
    mkdirSync(join(real, "hc"), { recursive: true });
    mkdirSync(join(base, "elsewhere"));
    const link = join(base, "tmp");
    symlinkSync(real, link);
    const env = { PELEGATE_TEST: "1" };
    const guard = (path: string) => checkTestSocketGuard(env, path, link)?.kind;
    // A socket named through the link is allowed, and so is one named by its real path.
    equal(guard(join(link, "hc", "hc.sock")), undefined);
    equal(guard(join(real, "hc", "hc.sock")), undefined);
    // A socket in a directory that does not exist yet keeps its link form and is still allowed.
    equal(guard(join(link, "missing", "hc.sock")), undefined);
    // Outside the temp root, even next to it and with .. through the link, it is refused.
    equal(guard(join(base, "elsewhere", "hc.sock")), "guard");
    equal(guard(join(link, "..", "elsewhere", "hc.sock")), "guard");
    equal(guard(join(real, "..", "hc.sock")), "guard");
    equal(guard("/run/user/1000/herdr-core/default.sock"), "guard");
    // The refusal names the real path too, since that is what the socket was compared with.
    ok(
      checkTestSocketGuard(env, join(base, "elsewhere", "hc.sock"), link)?.message.includes(
        `${link} (${real})`,
      ),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("close rejects pending calls with kind closed and is idempotent", async () => {
  const conn = await connectHc(server.socketPath, deps());
  server.on("terminal.get", () => NO_REPLY);
  const p = conn.call("terminal.get", { terminal: "t1" });
  const failure = rejects(
    p,
    (e: unknown) => kindOf(e) === "closed" && (e as HcError).method === "terminal.get",
  );
  await until(() => server.count("terminal.get") > 0);
  await conn.close();
  await conn.close();
  await failure;
});

test("hcError builds a structural HcError", () => {
  const e = hcError("timeout", "m", { method: "hello", hint: "h" });
  ok(isHcError(e));
  deepEqual([e.name, e.kind, e.method, e.hint], ["HcError", "timeout", "hello", "h"]);
  equal(isHcError(new Error("plain")), false);
});
