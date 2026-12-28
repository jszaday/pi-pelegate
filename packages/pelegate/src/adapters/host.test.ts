import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { waitFor } from "../../test/support/wait.ts";
import { createNodeLaunchHost, nodeEndpointFs, nodeIds } from "./host.ts";

function tree(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(pi, "#!/bin/sh\n");
  chmodSync(pi, 0o755);
  const plain = join(bin, "notexec");
  writeFileSync(plain, "");
  chmodSync(plain, 0o644);
  return { dir, bin, pi, plain };
}

test("resolveCommand finds a bare name on the owner's PATH as an absolute real path", async (t) => {
  const { dir, bin, pi } = tree(t);
  const link = join(dir, "links");
  mkdirSync(link);
  symlinkSync(pi, join(link, "pi"));
  const host = createNodeLaunchHost({ PATH: `/nonexistent:${link}:${bin}` });
  assert.equal(await host.resolveCommand("pi"), pi, "the link resolves to the real file");
  assert.equal(await host.resolveCommand(pi), pi);
});

test("resolveCommand refuses missing, non-executable and relative commands", async (t) => {
  const { bin, plain } = tree(t);
  const host = createNodeLaunchHost({ PATH: bin });
  assert.equal(await host.resolveCommand("nope"), undefined);
  assert.equal(await host.resolveCommand("notexec"), undefined);
  assert.equal(await host.resolveCommand(plain), undefined);
  assert.equal(await host.resolveCommand("bin/pi"), undefined);
  assert.equal(await host.resolveCommand(""), undefined);
  assert.equal(await createNodeLaunchHost({}).resolveCommand("pi"), undefined, "no PATH");
});

test("pathKind tells directories, files and missing paths apart", async (t) => {
  const { dir, pi } = tree(t);
  const host = createNodeLaunchHost({});
  assert.equal(await host.pathKind(dir), "directory");
  assert.equal(await host.pathKind(pi), "file");
  assert.equal(await host.pathKind(join(dir, "missing")), "missing");
});

test("runCommand returns the output of a command run in that folder with exactly that env", async (t) => {
  const { dir } = tree(t);
  const host = createNodeLaunchHost({});
  const run = (script: string, timeoutMs = 60_000, signal?: AbortSignal) =>
    host.runCommand(
      { file: "/bin/sh", args: ["-c", script], cwd: dir, env: { ONLY: "this" }, timeoutMs },
      signal,
    );
  assert.deepEqual(await run('printf "%s %s %s" "$ONLY" "${HOME-unset}" "$PWD"'), {
    ok: true,
    stdout: `this unset ${await host.realpath(dir)}`,
  });
  assert.deepEqual(await run("echo partial; exit 3"), {
    ok: false,
    reason: "it exited with code 3",
  });
  // The command never ends by itself, so a slow machine cannot change which answer this is.
  assert.deepEqual(await run("exec sleep 3600", 100), {
    ok: false,
    reason: "it did not finish within 100 ms",
  });
  const missing = await host.runCommand({
    file: join(dir, "nope"),
    args: [],
    cwd: dir,
    env: {},
    timeoutMs: 60_000,
  });
  assert.ok(!missing.ok && missing.reason.includes("ENOENT"));
  await assert.rejects(async () => run("true", 60_000, AbortSignal.abort()));
});

test("runCommand names the signal that ended a command, and refuses too much output", async (t) => {
  // Registered before the folder's removal, which would take the pid with it.
  let pidFile = "";
  t.after(() => {
    try {
      process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {
      // Gone, as it should be.
    }
  });
  const { dir } = tree(t);
  const host = createNodeLaunchHost({});
  const run = (script: string, timeoutMs = 60_000) =>
    host.runCommand({
      file: "/bin/sh",
      args: ["-c", script],
      cwd: dir,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs,
    });
  assert.deepEqual(await run("echo not-for-the-message >&2; kill -TERM $$"), {
    ok: false,
    reason: "it was killed by SIGTERM",
  });
  assert.deepEqual(await run("head -c 9000000 /dev/zero"), {
    ok: false,
    reason: "it printed more than 8388608 bytes",
  });
  // Ignoring SIGTERM does not keep it running past its time. Should it, the test still ends it.
  pidFile = join(dir, "stubborn");
  assert.deepEqual(await run(`echo $$ > "${pidFile}"; trap '' TERM; exec sleep 3600`, 1000), {
    ok: false,
    reason: "it did not finish within 1000 ms",
  });
});

const running = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("aborting runCommand ends the command and everything it started", async (t) => {
  const { dir } = tree(t);
  const fifo = join(dir, "pid");
  execFileSync("mkfifo", [fifo]);
  const host = createNodeLaunchHost({});
  const abort = new AbortController();
  const command = host.runCommand(
    {
      file: "/bin/sh",
      args: ["-c", 'sleep 3600 & echo $! > "$0"; wait', fifo],
      cwd: dir,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 600_000,
    },
    abort.signal,
  );
  // Returns once the command has said which process it started.
  const grandchild = Number(await readFile(fifo, "utf8"));
  t.after(() => void (running(grandchild) && process.kill(grandchild, "SIGKILL")));
  assert.ok(running(grandchild));
  abort.abort();
  await assert.rejects(command, { name: "AbortError" });
  await waitFor(() => !running(grandchild), { what: "the grandchild to be gone" });
});

// An owner that runs a command which never ends, as its own process so that it can be stopped.
const OWNER = `
const { createRequire } = await import("node:module");
const require = createRequire(process.cwd() + "/");
const [host, fifo, cwd, mode] = process.argv.slice(1);
if (mode === "during-spawn") {
  // The signal arrives inside runCommand, as soon as the command has started its own process.
  const childProcess = require("node:child_process");
  const fs = require("node:fs");
  const spawn = childProcess.spawn;
  childProcess.spawn = (...args) => {
    const child = spawn(...args);
    fs.writeFileSync(1, fs.readFileSync(fifo, "utf8"));
    process.kill(process.pid, "SIGINT");
    return child;
  };
  require("node:module").syncBuiltinESMExports();
}
const { createNodeLaunchHost } = await import(host);
if (mode === "handled") {
  process.once("SIGINT", () => {});
  // An owner that handles the signal must not get it a second time.
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if (pid === process.pid) process.stdout.write("raised again; ");
    return kill(pid, signal);
  };
}
const run = (fifo) =>
  createNodeLaunchHost({}).runCommand({
    file: "/bin/sh",
    args: ["-c", 'sleep 3600 & echo $! > "$0"; wait', fifo],
    cwd,
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 600000,
  });
const command = run(fifo);
const second = process.argv[5];
if (second) run(second);
if (mode === "exit") process.stdin.once("data", () => process.exit(0));
const result = await command;
process.stdout.write(result.reason);
process.exit(0);
`;

for (const [mode, stop, ended] of [
  ["default", "SIGINT", { code: null, signal: "SIGINT", output: "" }],
  ["default", "SIGTERM", { code: null, signal: "SIGTERM", output: "" }],
  ["default", "SIGHUP", { code: null, signal: "SIGHUP", output: "" }],
  ["handled", "SIGINT", { code: 0, signal: null, output: "it was killed by SIGKILL" }],
  ["exit", undefined, { code: 0, signal: null, output: "" }],
] as const)
  test(`a command ends with its owner (${mode}, ${stop ?? "process.exit"})`, async (t) => {
    const { dir } = tree(t);
    const fifo = join(dir, "pid");
    execFileSync("mkfifo", [fifo]);
    const host = new URL("./host.ts", import.meta.url).href;
    const owner = spawn(
      process.execPath,
      ["--input-type=module", "-e", OWNER, host, fifo, dir, mode],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    t.after(() => void owner.kill("SIGKILL"));
    let output = "";
    owner.stdout.on("data", (chunk) => (output += chunk));
    const closed = once(owner, "close");
    const grandchild = Number(await readFile(fifo, "utf8"));
    t.after(() => void (running(grandchild) && process.kill(grandchild, "SIGKILL")));
    if (stop) owner.kill(stop);
    else owner.stdin.write("exit");
    const [code, signal] = await closed;
    assert.deepEqual({ code, signal, output }, ended);
    await waitFor(() => !running(grandchild), { what: "the grandchild to be gone" });
  });

test("a signal that arrives while the command is being started still ends it", async (t) => {
  const { dir } = tree(t);
  const fifo = join(dir, "pid");
  execFileSync("mkfifo", [fifo]);
  const host = new URL("./host.ts", import.meta.url).href;
  const owner = spawn(
    process.execPath,
    ["--input-type=module", "-e", OWNER, host, fifo, dir, "during-spawn"],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => void owner.kill("SIGKILL"));
  let output = "";
  owner.stdout.on("data", (chunk) => (output += chunk));
  const [, signal] = await once(owner, "close");
  const grandchild = Number(output);
  t.after(() => void (running(grandchild) && process.kill(grandchild, "SIGKILL")));
  assert.ok(grandchild > 0);
  assert.equal(signal, "SIGINT");
  await waitFor(() => !running(grandchild), { what: "the grandchild to be gone" });
});

test("a signal to the owner ends every command that is running", async (t) => {
  const { dir } = tree(t);
  const fifos = [join(dir, "one"), join(dir, "two")];
  execFileSync("mkfifo", fifos);
  const host = new URL("./host.ts", import.meta.url).href;
  const owner = spawn(
    process.execPath,
    ["--input-type=module", "-e", OWNER, host, fifos[0]!, dir, "default", fifos[1]!],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => void owner.kill("SIGKILL"));
  const closed = once(owner, "close");
  const grandchildren = await Promise.all(
    fifos.map(async (fifo) => Number(await readFile(fifo, "utf8"))),
  );
  t.after(() => {
    for (const pid of grandchildren) if (running(pid)) process.kill(pid, "SIGKILL");
  });
  owner.kill("SIGINT");
  await closed;
  await waitFor(() => !grandchildren.some(running), { what: "both grandchildren to be gone" });
});

test("commands running at once share one set of owner listeners, removed with the last", async (t) => {
  const { dir } = tree(t);
  const host = createNodeLaunchHost({});
  const counts = () =>
    ["exit", "SIGINT", "SIGTERM", "SIGHUP"].map((event) => process.listenerCount(event));
  const before = counts();
  const commands = Array.from({ length: 12 }, () =>
    host.runCommand({ file: "/bin/sh", args: ["-c", ":"], cwd: dir, env: {}, timeoutMs: 600_000 }),
  );
  assert.deepEqual(
    counts(),
    before.map((count) => count + 1),
  );
  await Promise.all(commands);
  assert.deepEqual(counts(), before);
});

test("the endpoint fs reader reports missing paths as undefined, not errors", (t) => {
  const { dir, pi } = tree(t);
  assert.equal(nodeEndpointFs.readText(pi), "#!/bin/sh\n");
  assert.equal(nodeEndpointFs.readText(join(dir, "x")), undefined);
  assert.equal(nodeEndpointFs.isDir(dir), true);
  assert.equal(nodeEndpointFs.isDir(pi), false);
  assert.equal(nodeEndpointFs.realpath(join(dir, "x")), undefined);
});

test("ids are lowercase v4 UUIDs", () => {
  assert.match(
    nodeIds.uuid(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("realpath resolves links and returns undefined for a missing path", async (t) => {
  const { dir, bin } = tree(t);
  const link = join(dir, "link");
  symlinkSync(bin, link);
  const host = createNodeLaunchHost({});
  assert.equal(await host.realpath(link), bin);
  assert.equal(await host.realpath(join(dir, "missing")), undefined);
  await assert.rejects(host.realpath(bin, AbortSignal.abort()));
});
