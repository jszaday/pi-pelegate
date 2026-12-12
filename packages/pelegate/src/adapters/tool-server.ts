// The owner-tool socket server (issue #98): serves one owner session's tools to bash-only hosts
// over a Unix socket, so `pelegate tool <name> --json -` can reach the long-lived owner runtime
// without a persistent MCP proxy and without shell-quoting JSON. Contract: ports/tool-server.ts.
//
// Decisions:
// - Location: `<dataRoot>/tools/<hash of session id>.sock`. The directory is created 0700 and must
//   be a real directory owned by this user, with no group or other access; the socket is 0600. The
//   data root is resolved with realpath first, so the socket path never goes through a link (prior-art
//   idea 20). A Unix socket path is limited to about 107 bytes, so the file is named by a short hash
//   of the session id and a too-long path is refused with a cause and an action, never truncated.
// - Caller check, stated plainly. Node cannot read SO_PEERCRED, so the server does not learn the
//   caller's uid or process. It relies on two things: the kernel's mode check (only this user can
//   open a 0600 socket in a 0700 directory), and a random per-start token that the owner's host
//   gives only to its own shell. A request without the right token is refused before its content is
//   read for anything else. The token belongs to this one server, which serves one session's tools
//   and no other's, so the token proves the caller was handed this session's shell environment. It is
//   compared in constant time, held in memory only, and never logged or written to a file.
// - Single instance: a socket file with no listener is stale and replaced; one with a live listener
//   means this session already has a server, so start refuses; anything that is not a socket is never
//   deleted.
// - Closing stops the listener; libuv unlinks the path it bound, so nothing here deletes by path.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { ServedTool, StartToolServer, ToolServer } from "../ports/tool-server.ts";
import {
  encodeLine,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  parseRequest,
  REQUEST_READ_TIMEOUT_MS,
  SOCKET_NAME_HEX,
  SOCKET_PATH_MAX_BYTES,
  TOKEN_BYTES,
  TOOL_SOCKET_ENV,
  TOOL_TOKEN_ENV,
  type ToolErrorCode,
  type ToolRequest,
  type ToolResponse,
} from "./tool-protocol.ts";

const DIR_MODE = 0o700; // pelegate-protocol: owner-only directory bits
const SOCKET_MODE = 0o600; // pelegate-protocol: owner-only socket bits
const GROUP_OTHER_BITS = 0o077; // pelegate-protocol: the permission bits a private directory must not have
const UMASK_NO_GROUP_OTHER = 0o177; // pelegate-protocol: umask that makes a new socket 0600
const NEWLINE = 0x0a; // pelegate-protocol: ends a protocol message

export const TOOLS_DIR = "tools";

const refuse = (what: string, action: string): Error =>
  new Error(`owner tool socket: ${what}. Action: ${action}.`);

/** `<realDataRoot>/tools/<hash>.sock` for a session. */
export function toolSocketPath(realDataRoot: string, sessionId: string): string {
  const name = createHash("sha256").update(sessionId).digest("hex").slice(0, SOCKET_NAME_HEX);
  return join(realDataRoot, TOOLS_DIR, `${name}.sock`);
}

/** Creates (if needed) and verifies the private directory; returns it and the data root's real path. */
function preparePrivateDir(dataRoot: string): {
  realRoot: string;
  dir: string;
} {
  let realRoot: string;
  try {
    mkdirSync(dataRoot, { recursive: true, mode: DIR_MODE });
    realRoot = realpathSync(dataRoot);
  } catch (error) {
    throw refuse(
      `cannot use the data root ${dataRoot} (${(error as Error).message})`,
      "make it a writable directory or set PELEGATE_DATA_DIR to one",
    );
  }
  const dir = join(realRoot, TOOLS_DIR);
  try {
    mkdirSync(dir, { mode: DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST")
      throw refuse(
        `cannot create ${dir} (${(error as Error).message})`,
        "make the data root writable",
      );
  }
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw refuse(
      `${dir} is not a plain directory (a link or a file is there)`,
      `remove it, then start the owner again`,
    );
  if (stat.uid !== process.getuid?.())
    throw refuse(
      `${dir} is owned by another user (uid ${stat.uid})`,
      "do not share the data root between users; set PELEGATE_DATA_DIR to a directory of your own",
    );
  if ((stat.mode & GROUP_OTHER_BITS) !== 0)
    throw refuse(
      `${dir} is accessible to group or others (mode ${(stat.mode & 0o777).toString(8)})`, // pelegate-protocol: permission bits mask
      `run \`chmod 700 ${dir}\` and start the owner again`,
    );
  if (realpathSync(dir) !== dir)
    throw refuse(`${dir} resolves outside the data root`, "remove the link and start again");
  return { realRoot, dir };
}

/** Whether something listens at `path`: a connect succeeds (live), is refused (stale) or cannot be told. */
function probe(path: string): Promise<"live" | "stale" | "gone" | Error> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve("live");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(error.code === "ECONNREFUSED" ? "stale" : error.code === "ENOENT" ? "gone" : error);
    });
  });
}

/** Removes a stale socket file; refuses a live server or a file that is not a socket. */
async function clearPath(path: string, sessionId: string): Promise<void> {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return; // nothing there
  }
  if (!stat.isSocket())
    throw refuse(
      `${path} exists and is not a socket, so it is left alone`,
      "remove it by hand and start the owner again",
    );
  const state = await probe(path);
  if (state === "live")
    throw refuse(
      `session ${sessionId} already has a live tool server at ${path}`,
      "stop the other owner process for this session, or use a different session id",
    );
  if (state instanceof Error)
    throw refuse(
      `cannot tell whether ${path} is in use (${state.message})`,
      "check its permissions, or remove it if its owner is gone",
    );
  if (state === "stale") unlinkSync(path);
}

const sameToken = (offered: string, expected: Buffer): boolean => {
  const digest = createHash("sha256").update(offered).digest();
  return timingSafeEqual(digest, expected);
};

const failure = (code: ToolErrorCode, message: string): ToolResponse => ({
  ok: false,
  code,
  message,
});

export const startToolServer: StartToolServer = async ({
  dataRoot,
  sessionId,
  tools,
}): Promise<ToolServer> => {
  if (sessionId === "")
    throw refuse("the session id is empty", "give the owner a session id before serving tools");
  const byName = new Map<string, ServedTool>();
  for (const tool of tools) {
    if (byName.has(tool.name))
      throw refuse(`tool ${JSON.stringify(tool.name)} is listed twice`, "list each tool once");
    byName.set(tool.name, tool);
  }
  const { realRoot } = preparePrivateDir(dataRoot);
  const socketPath = toolSocketPath(realRoot, sessionId);
  const pathBytes = Buffer.byteLength(socketPath);
  if (pathBytes > SOCKET_PATH_MAX_BYTES)
    throw refuse(
      `the socket path is ${pathBytes} bytes, over the ${SOCKET_PATH_MAX_BYTES} a Unix socket allows (${socketPath})`,
      "set PELEGATE_DATA_DIR to a shorter directory, for example one under /tmp or your home",
    );
  await clearPath(socketPath, sessionId);

  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const expected = createHash("sha256").update(token).digest();
  const names = [...byName.keys()];
  const connections = new Set<Socket>();

  async function answer(request: ToolRequest): Promise<ToolResponse> {
    if (request.list === true) return { ok: true, text: names.join("\n"), isError: false };
    const tool = byName.get(request.tool ?? "");
    if (tool === undefined)
      return failure(
        "unknown_tool",
        `unknown tool ${JSON.stringify(request.tool)}. Available tools: ${names.join(", ")}. Action: call one of these, or run \`pelegate tool\` to list them`,
      );
    let result: { text: string; isError: boolean };
    try {
      result = await tool.call(request.args ?? {});
    } catch (error) {
      // A tool reports its failures as results; a throw is a bug in it, which the caller must still hear.
      return {
        ok: true,
        isError: true,
        text: `tool ${tool.name} failed unexpectedly: ${error instanceof Error ? error.message : String(error)}. Action: report this to the user; the call may or may not have taken effect, so check with list_agents before repeating it.`,
      };
    }
    if (Buffer.byteLength(result.text) > MAX_RESPONSE_BYTES)
      return failure(
        "too_large",
        `the result of ${tool.name} is larger than ${MAX_RESPONSE_BYTES} bytes. Action: ask for less, or read the evidence it refers to with read_evidence`,
      );
    return { ok: true, text: result.text, isError: result.isError };
  }

  async function handle(line: string): Promise<ToolResponse> {
    const parsed = parseRequest(line);
    const offered = parsed.ok ? parsed.request.token : parsed.token;
    if (!sameToken(offered, expected))
      return failure(
        "auth",
        "the token is missing or wrong. Action: run the command from the shell the owner started (it carries the current PELEGATE_TOOL_TOKEN); if the owner restarted, open a fresh shell in it",
      );
    if (!parsed.ok)
      return failure(
        "bad_request",
        `${parsed.reason}. Action: send one JSON object per connection, for example {"token":"...","tool":"list_agents","args":{}}`,
      );
    return answer(parsed.request);
  }

  const server: Server = createServer((socket) => {
    connections.add(socket);
    socket.on("error", () => undefined); // a vanished caller is not the server's problem
    let received = Buffer.alloc(0);
    let done = false;
    const reply = (response: ToolResponse): void => {
      done = true;
      clearTimeout(timer);
      if (!socket.destroyed) socket.end(encodeLine(response));
    };
    const timer = setTimeout(
      () =>
        reply(
          failure(
            "timeout",
            "no complete request line arrived in time. Action: send the whole request, ending in a newline, at once",
          ),
        ),
      REQUEST_READ_TIMEOUT_MS,
    );
    socket.on("close", () => {
      clearTimeout(timer);
      connections.delete(socket);
    });
    socket.on("data", (chunk: Buffer) => {
      if (done) return;
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(NEWLINE);
      if (newline < 0 && received.length <= MAX_REQUEST_BYTES) return;
      if (newline < 0 || newline > MAX_REQUEST_BYTES) {
        // Refuse the oversize request without parsing, and without checking the token: nothing is run.
        reply(
          failure(
            "too_large",
            `the request is larger than ${MAX_REQUEST_BYTES} bytes. Action: pass less data in the arguments`,
          ),
        );
        return;
      }
      done = true;
      clearTimeout(timer);
      const line = received.subarray(0, newline).toString("utf8");
      handle(line).then(
        (response) => {
          if (!socket.destroyed) socket.end(encodeLine(response));
        },
        () => socket.destroy(),
      );
    });
  });

  // The umask makes the socket 0600 from the instant it exists; the 0700 directory already keeps
  // others out. `listen` binds synchronously for a path, so the umask is restored before it returns.
  const previousUmask = process.umask(UMASK_NO_GROUP_OTHER);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
      process.umask(previousUmask);
    });
  } catch (error) {
    process.umask(previousUmask);
    server.close();
    throw refuse(
      `cannot listen on ${socketPath} (${(error as Error).message})`,
      "check that the directory is writable and no other process holds the path",
    );
  }

  const created = lstatSync(socketPath);
  try {
    if ((created.mode & GROUP_OTHER_BITS) !== 0) chmodSync(socketPath, SOCKET_MODE);
    const verified = lstatSync(socketPath);
    if (!verified.isSocket() || (verified.mode & GROUP_OTHER_BITS) !== 0)
      throw new Error("mode is not 0600");
  } catch (error) {
    server.close();
    throw refuse(
      `the socket ${socketPath} is not private (${(error as Error).message})`,
      "check the data root's filesystem permissions",
    );
  }

  let closing: Promise<void> | undefined;
  return {
    socketPath,
    env: { [TOOL_SOCKET_ENV]: socketPath, [TOOL_TOKEN_ENV]: token },
    close(): Promise<void> {
      closing ??= new Promise<void>((resolve) => {
        for (const socket of connections) socket.destroy();
        server.close(() => {
          try {
            const now = lstatSync(socketPath);
            if (now.isSocket() && now.ino === created.ino && now.dev === created.dev)
              unlinkSync(socketPath);
          } catch {
            // already gone
          }
          resolve();
        });
      });
      return closing;
    },
  };
};
