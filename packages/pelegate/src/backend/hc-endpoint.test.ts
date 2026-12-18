import { deepEqual, equal, throws } from "node:assert/strict";
import { test } from "node:test";
import type { HcEndpointInput } from "../ports/hc.ts";
import { type HcEndpointFs, parseConfigSocket, resolveHcEndpoint } from "./hc-endpoint.ts";
import { isHcError } from "./hc-rpc.ts";

interface FsFake extends HcEndpointFs {
  reads: string[];
}

function fakeFs(
  files: Record<string, string> = {},
  dirs: string[] = [],
  links: Record<string, string> = {},
): FsFake {
  const reads: string[] = [];
  return {
    reads,
    readText: (p) => {
      reads.push(p);
      return files[p];
    },
    isDir: (p) => dirs.includes(p),
    realpath: (p) => links[p] ?? (p in links || Object.values(links).includes(p) ? p : undefined),
  };
}

function input(env: Record<string, string>, over: Partial<HcEndpointInput> = {}): HcEndpointInput {
  return {
    env: { HOME: "/home/u", ...env },
    socketPathSetting: "",
    uid: 1000,
    platform: "linux",
    ...over,
  };
}

test("order: setting beats HC_TERMINAL_SOCKET beats HC_SOCKET beats config beats default", () => {
  const files = { "/home/u/.config/herdr-core/config.toml": 'socket = "/c/hc.sock"\n' };
  const env = { HC_TERMINAL_SOCKET: "/t/hc.sock", HC_SOCKET: "/s/hc.sock", XDG_RUNTIME_DIR: "/xr" };
  const fs = fakeFs(files);
  const got = (e: Record<string, string>, setting = "") =>
    resolveHcEndpoint(input(e, { socketPathSetting: setting }), fs);
  deepEqual(got(env, "/set/hc.sock"), { socketPath: "/set/hc.sock", source: "setting" });
  deepEqual(got(env).source, "HC_TERMINAL_SOCKET");
  deepEqual(got({ HC_SOCKET: "/s/hc.sock", XDG_RUNTIME_DIR: "/xr" }), {
    socketPath: "/s/hc.sock",
    source: "HC_SOCKET",
  });
  deepEqual(got({ XDG_RUNTIME_DIR: "/xr" }), { socketPath: "/c/hc.sock", source: "config" });
  deepEqual(resolveHcEndpoint(input({ XDG_RUNTIME_DIR: "/xr" }), fakeFs()), {
    socketPath: "/xr/herdr-core/default.sock",
    source: "runtime-dir",
  });
});

test("empty env values count as unset, as in hc", () => {
  const e = resolveHcEndpoint(
    input({ HC_TERMINAL_SOCKET: "", HC_SOCKET: "", XDG_RUNTIME_DIR: "/xr" }),
    fakeFs(),
  );
  equal(e.source, "runtime-dir");
});

test("config.toml is read from XDG_CONFIG_HOME, else HOME/.config, and only when needed", () => {
  const fs = fakeFs({ "/cfg/herdr-core/config.toml": "socket = '/lit/hc.sock'" });
  deepEqual(resolveHcEndpoint(input({ XDG_CONFIG_HOME: "/cfg" }), fs), {
    socketPath: "/lit/hc.sock",
    source: "config",
  });
  const skipped = fakeFs();
  resolveHcEndpoint(input({ HC_SOCKET: "/s/hc.sock" }), skipped);
  deepEqual(skipped.reads, []);
  const home = fakeFs();
  resolveHcEndpoint(input({ XDG_RUNTIME_DIR: "/xr" }), home);
  deepEqual(home.reads, ["/home/u/.config/herdr-core/config.toml"]);
});

test("default socket: HC_SESSION, /run/user fallback only if it exists, else the state dir", () => {
  const env = { HC_SESSION: " work " };
  equal(
    resolveHcEndpoint(input({ ...env, XDG_RUNTIME_DIR: "/xr" }), fakeFs()).socketPath,
    "/xr/herdr-core/work.sock",
  );
  equal(
    resolveHcEndpoint(input(env), fakeFs({}, ["/run/user/1000"])).socketPath,
    "/run/user/1000/herdr-core/work.sock",
  );
  equal(
    resolveHcEndpoint(input({ ...env, XDG_STATE_HOME: "/st" }), fakeFs()).socketPath,
    "/st/herdr-core/work/work.sock",
  );
  equal(
    resolveHcEndpoint(input({}), fakeFs()).socketPath,
    "/home/u/.local/state/herdr-core/default/default.sock",
  );
});

test("an invalid HC_SESSION is refused with the cause and the action", () => {
  for (const bad of ["a/b", "..", "x:y"]) {
    throws(
      () => resolveHcEndpoint(input({ HC_SESSION: bad, XDG_RUNTIME_DIR: "/xr" }), fakeFs()),
      (e: unknown) =>
        isHcError(e) && e.kind === "invalid_params" && /unset HC_SESSION/.test(e.message),
    );
  }
  // Not consulted when another source decides the path.
  equal(
    resolveHcEndpoint(input({ HC_SESSION: "a/b", HC_SOCKET: "/s/x.sock" }), fakeFs()).source,
    "HC_SOCKET",
  );
});

test("S5: length is checked for the socket and its .holder.<8hex>.sock sibling", () => {
  const withLen = (n: number) => `/${"d".repeat(n - "/x.sock".length - 1)}/x.sock`;
  // Longest allowed: holder path (socket + 7) + 1 + 8 must be <= 107, so socket <= 91 bytes.
  const ok = withLen(91);
  equal(ok.length, 91);
  equal(resolveHcEndpoint(input({ HC_SOCKET: ok }), fakeFs()).socketPath, ok);
  const holderTooLong = withLen(92);
  throws(
    () => resolveHcEndpoint(input({ HC_SOCKET: holderTooLong }), fakeFs()),
    (e: unknown) =>
      isHcError(e) &&
      e.kind === "path_too_long" &&
      /holder/.test(e.message) &&
      /shorter/.test(e.message),
  );
  throws(
    () => resolveHcEndpoint(input({}, { socketPathSetting: withLen(200) }), fakeFs()),
    (e: unknown) => isHcError(e) && e.kind === "path_too_long",
  );
});

test("S5: the limit is 104 bytes on macOS and the BSDs, 108 on Linux and elsewhere (#249)", () => {
  // A path of exactly n bytes; HC_SOCKET values are checked as given.
  const withLen = (n: number) => `/${"d".repeat(n - "/x.sock".length - 1)}/x.sock`;
  const holder = (n: number) => n + ".holder".length + 1 + 8; // stem.holder.<8hex>.sock
  const resolve = (path: string, platform: NodeJS.Platform) =>
    resolveHcEndpoint(input({ HC_SOCKET: path }, { platform }), fakeFs()).socketPath;
  const tooLong = (e: unknown) =>
    isHcError(e) && e.kind === "path_too_long" && /at most 103\b/.test(e.message);
  // Linux boundary: the longest path (the holder sibling) may be 107 bytes, not 108.
  equal(holder(91), 107);
  equal(resolve(withLen(91), "linux"), withLen(91));
  throws(() => resolve(withLen(92), "linux"), /at most 107\b/);
  // macOS: a holder sibling of 104 to 107 bytes fits Linux but not darwin's 104-byte sun_path.
  for (const n of [88, 89, 90, 91]) {
    equal(resolve(withLen(n), "linux"), withLen(n));
    throws(() => resolve(withLen(n), "darwin"), tooLong, `holder of ${holder(n)} bytes on darwin`);
  }
  equal(holder(87), 103);
  for (const platform of ["darwin", "freebsd", "openbsd", "netbsd"] as const)
    equal(resolve(withLen(87), platform), withLen(87));
  // Every other platform keeps the 108-byte limit it had before.
  for (const platform of ["win32", "sunos", "aix", "android"] as const) {
    equal(resolve(withLen(91), platform), withLen(91));
    throws(() => resolve(withLen(92), platform), /at most 107\b/);
  }
});

test("HC_TERMINAL_ID is trusted only when HC_TERMINAL_SOCKET equals the resolved socket", () => {
  const fs = fakeFs();
  const base = { HC_TERMINAL_ID: "t7", XDG_RUNTIME_DIR: "/xr" };
  equal(
    resolveHcEndpoint(input({ ...base, HC_TERMINAL_SOCKET: "/t/hc.sock" }), fs).callerTerminalId,
    "t7",
  );
  // The setting points elsewhere: the id belongs to another core.
  equal(
    resolveHcEndpoint(
      input({ ...base, HC_TERMINAL_SOCKET: "/t/hc.sock" }, { socketPathSetting: "/o/hc.sock" }),
      fs,
    ).callerTerminalId,
    undefined,
  );
  // No HC_TERMINAL_SOCKET at all: not inside a terminal of this core.
  equal(
    resolveHcEndpoint(input({ ...base, HC_SOCKET: "/s/hc.sock" }), fs).callerTerminalId,
    undefined,
  );
  // No id, no caller.
  equal(
    resolveHcEndpoint(input({ HC_TERMINAL_SOCKET: "/t/hc.sock" }), fs).callerTerminalId,
    undefined,
  );
});

test("trust compares real paths, so a symlinked setting still matches", () => {
  const fs = fakeFs({}, [], { "/link/hc.sock": "/real/hc.sock", "/real/hc.sock": "/real/hc.sock" });
  const e = resolveHcEndpoint(
    input(
      { HC_TERMINAL_ID: "t2", HC_TERMINAL_SOCKET: "/real/hc.sock" },
      { socketPathSetting: "/link/hc.sock" },
    ),
    fs,
  );
  equal(e.source, "setting");
  equal(e.callerTerminalId, "t2");
  // Negative control: without the link the same pair is distrusted.
  const none = resolveHcEndpoint(
    input(
      { HC_TERMINAL_ID: "t2", HC_TERMINAL_SOCKET: "/real/hc.sock" },
      { socketPathSetting: "/link/hc.sock" },
    ),
    fakeFs(),
  );
  equal(none.callerTerminalId, undefined);
});

test("parseConfigSocket reads the top-level socket key only", () => {
  equal(parseConfigSocket('shell = "sh"\nsocket = "/a b/hc.sock" # c\n'), "/a b/hc.sock");
  equal(parseConfigSocket("socket = '/lit'"), "/lit");
  equal(parseConfigSocket('[machines]\nsocket = "/nope"'), undefined);
  equal(parseConfigSocket('socket = ""'), undefined);
  equal(parseConfigSocket("notes = true"), undefined);
  equal(parseConfigSocket('socket = "/q\\"x"'), '/q"x');
});
