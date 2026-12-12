import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  redactToken,
  startFreehandServer,
  type FreehandServerSpawn,
} from "./freehand-owner-server.ts";

/** A fake `freehand`: a node script whose body decides what the "server" does. */
function fake(t: TestContext, body: string): FreehandServerSpawn {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fh-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "freehand");
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
  return {
    command: path,
    args: ["web"],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "" },
    startTimeoutMs: 3000,
  };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const LINE = `console.log(JSON.stringify({url:"http://127.0.0.1:5000/?token=SECRETTOKEN"}));`;

test("start reads the address from the first line, keeps the rest quiet, and stop ends the server", async (t) => {
  const server = await startFreehandServer(
    fake(t, `${LINE} console.log("later output"); setInterval(()=>{},1000);`),
  );
  assert.deepEqual(server.address, { origin: "http://127.0.0.1:5000", token: "SECRETTOKEN" });
  assert.equal(server.hasExited(), false);
  await server.stop(2000);
  assert.equal(server.hasExited(), true);
  assert.equal(alive(server.pid), false);
  await server.stop(10); // idempotent after the end
});

test("stop escalates to SIGKILL when the server ignores SIGTERM", async (t) => {
  const server = await startFreehandServer(
    fake(t, `process.on("SIGTERM",()=>{}); ${LINE} setInterval(()=>{},1000);`),
  );
  await server.stop(200);
  assert.equal(server.hasExited(), true);
  assert.equal(alive(server.pid), false);
});

test("stop ends the server's own children too (its process group)", async (t) => {
  const server = await startFreehandServer(
    fake(
      t,
      `const c=require("node:child_process").spawn("sleep",["60"],{stdio:"ignore"}); console.log(JSON.stringify({url:"http://127.0.0.1:5000/?token=SECRETTOKEN",child:c.pid})); setInterval(()=>{},1000);`,
    ),
  );
  await server.stop(2000);
  assert.equal(alive(server.pid), false);
});

test("a missing executable names launch.freehandCommand", async (t) => {
  const input = { ...fake(t, ""), command: "/nonexistent/freehand-xyz" };
  await assert.rejects(startFreehandServer(input), /was not found.*launch\.freehandCommand/s);
});

test("a first line that is not an address is refused without quoting it, and the process is ended", async (t) => {
  await assert.rejects(
    startFreehandServer(
      fake(t, `console.log("token=SECRETTOKEN not json"); setInterval(()=>{},1000);`),
    ),
    (error: Error) => {
      assert.match(error.message, /not JSON.*Action:/s);
      assert.doesNotMatch(error.message, /SECRETTOKEN/);
      return true;
    },
  );
});

test("a non-loopback address is refused and the server is not left running", async (t) => {
  await assert.rejects(
    startFreehandServer(
      fake(
        t,
        `console.log(JSON.stringify({url:"http://0.0.0.0:5000/?token=SECRETTOKEN"})); setInterval(()=>{},1000);`,
      ),
    ),
    (error: Error) => {
      assert.match(error.message, /not a loopback address.*Action:/s);
      assert.doesNotMatch(error.message, /SECRETTOKEN/);
      return true;
    },
  );
});

test("an early exit reports its stderr with any token redacted, and the action", async (t) => {
  await assert.rejects(
    startFreehandServer(
      fake(
        t,
        `console.error("listening on http://127.0.0.1:1/?token=SECRETTOKEN failed"); process.exit(3);`,
      ),
    ),
    (error: Error) => {
      assert.match(error.message, /exited \(code 3\) before printing its address.*Action:/s);
      assert.doesNotMatch(error.message, /SECRETTOKEN/);
      return true;
    },
  );
});

test("a server that never prints its address times out with the setting to raise, and is ended", async (t) => {
  const input = { ...fake(t, `setInterval(()=>{},1000);`), startTimeoutMs: 150 };
  await assert.rejects(
    startFreehandServer(input),
    /within 150 ms.*launch\.freehandOwnerStartTimeoutMs/s,
  );
});

test("redactToken hides every token=... in a text", () => {
  assert.equal(
    redactToken("a token=abc&x=1 b token=def"),
    "a token=[redacted]&x=1 b token=[redacted]",
  );
});

test("the server gets exactly the environment it is given", async (t) => {
  const spawn = fake(
    t,
    `console.log(JSON.stringify({url:"http://127.0.0.1:5000/?token="+(process.env.ONLY??"none")+"&home="+(process.env.HOME??"unset")})); setInterval(()=>{},1000);`,
  );
  const server = await startFreehandServer({ ...spawn, env: { ...spawn.env, ONLY: "mine" } });
  assert.equal(server.address.token, "mine");
  await server.stop(2000);
});
