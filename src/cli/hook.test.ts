import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hookSettings, keepPeerLabels, parseHookInput, shellQuote, type PeerHc } from "./hook.ts";

test("parseHookInput reads session_id and source and ignores everything else", () => {
  assert.deepEqual(
    parseHookInput(
      '{"session_id":"abc","source":"clear","cwd":"/x","hook_event_name":"SessionStart"}',
    ),
    { sessionId: "abc", source: "clear" },
  );
  assert.deepEqual(parseHookInput('{"session_id":"abc","hook_event_name":"Stop"}'), {
    sessionId: "abc",
  });
});

test("parseHookInput returns nothing for empty, malformed or mistyped input", () => {
  for (const raw of ["", "not json", "null", "[]", '"s"', '{"session_id":7}', '{"session_id":""}'])
    assert.deepEqual(parseHookInput(raw), {}, JSON.stringify(raw));
});

test("shellQuote survives a shell round trip, including spaces and single quotes", () => {
  for (const word of ["/a b/c", "it's", '$HOME `x` "y"', "plain"]) {
    const run = spawnSync("sh", ["-c", `printf %s ${shellQuote(word)}`], { encoding: "utf8" });
    assert.equal(run.stdout, word);
  }
});

test("hookSettings arms rewake on SessionStart and Stop with absolute, quoted paths", () => {
  const settings = hookSettings({
    nodePath: "/opt/my node/bin/node",
    mainPath: "/w/src/cli/main.ts",
  }) as {
    hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
  };
  assert.deepEqual(Object.keys(settings.hooks).sort(), ["SessionStart", "Stop"]);
  for (const event of ["SessionStart", "Stop"]) {
    assert.deepEqual(settings.hooks[event], [
      {
        hooks: [
          {
            type: "command",
            command: "'/opt/my node/bin/node' '/w/src/cli/main.ts' hook rewake",
            asyncRewake: true,
            timeout: 3600,
          },
        ],
      },
    ]);
  }
});

test("`hook settings` prints settings whose command runs this checkout's main.ts", () => {
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(process.execPath, [main, "hook", "settings"], {
    encoding: "utf8",
    env: {},
  });
  assert.equal(run.status, 0, run.stderr);
  const command = JSON.parse(run.stdout).hooks.SessionStart[0].hooks[0].command as string;
  assert.equal(command, `${shellQuote(process.execPath)} ${shellQuote(main)} hook rewake`);
});

test("keepPeerLabels drops label removals but forwards real label sets and reads", async () => {
  const calls: string[] = [];
  const terminal = { address: "t1" };
  const hc = {
    get: async () => (calls.push("get"), terminal),
    list: async () => (calls.push("list"), { terminals: [] }),
    label: async (_t: string, labels: Record<string, string>) => (
      calls.push(`label ${JSON.stringify(labels)}`),
      terminal
    ),
  } as unknown as PeerHc;
  const kept = keepPeerLabels(hc);
  await kept.label("t1", { "pelegate.peer": "", "pelegate.peer.name": "" });
  assert.deepEqual(calls, ["get"], "a removal never reaches hc.label");
  await kept.label("t1", { "pelegate.peer": "abc" });
  assert.equal(calls.at(-1), 'label {"pelegate.peer":"abc"}');
  await kept.list({} as never);
  assert.equal(calls.at(-1), "list");
});
