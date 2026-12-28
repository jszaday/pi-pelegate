// A Claude Code child runs without the installed plugins unless its definition names them (#68):
// what its settings say, and every way a launch is refused instead.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  definition,
  expectFailure,
  expectOk,
  newWorld,
  settingsWith,
} from "../../test/support/delegation-world.ts";
import { asLeaf } from "../definitions/agent-definitions.ts";
import {
  BUILT_IN_PLUGINS_OFF,
  choosePlugins,
  refusedClaudeFlag,
  settingsPluginIds,
} from "../kinds/claude-plugins.ts";
import type { AgentDefinition } from "../ports/definitions.ts";
import { Delegation } from "./delegation.ts";

const CLAUDE_PATH = "/opt/claude/bin/claude";
const EASEL = "cc-plugin-easel@builtin";
const INSTALLED = ["tool-a@market", "tool-b@other", "shipped@builtin"];
const listing = (ids: readonly string[] = INSTALLED) =>
  JSON.stringify(ids.map((id) => ({ id, enabled: true, version: "1" })));

test("every installed plugin is off, built-in ones left alone except the listed one", () => {
  assert.deepEqual(BUILT_IN_PLUGINS_OFF, [EASEL]);
  assert.deepEqual(choosePlugins(listing(), []), {
    enabledPlugins: { "tool-a@market": false, "tool-b@other": false, [EASEL]: false },
  });
  assert.deepEqual(choosePlugins("[]", []), { enabledPlugins: { [EASEL]: false } });
});

test("a named plugin is on, also a built-in that pelegate turns off", () => {
  assert.deepEqual(choosePlugins(listing(), ["tool-b@other", EASEL]), {
    enabledPlugins: { "tool-a@market": false, "tool-b@other": true, [EASEL]: true },
  });
});

test("a named plugin that is not installed, or an unreadable listing, is reported", () => {
  assert.deepEqual(choosePlugins(listing(), ["tool-a@market", "tool-a@other"]), {
    missing: ["tool-a@other"],
  });
  for (const bad of ["", "not json", "{}", "[1]", '[{"name":"x"}]', '[{"id":""}]'])
    assert.ok("unreadable" in choosePlugins(bad, []), bad);
});

test("a plugin only the settings name is off unless the definition names it", () => {
  const configured = ["only-configured@market", "tool-a@market", "named@market"];
  assert.deepEqual(choosePlugins(listing(["tool-a@market", "named@market"]), [], configured), {
    enabledPlugins: {
      "tool-a@market": false,
      "named@market": false,
      "only-configured@market": false,
      [EASEL]: false,
    },
  });
  const named = choosePlugins(listing(["named@market"]), ["named@market"], configured);
  assert.ok("enabledPlugins" in named);
  assert.equal(named.enabledPlugins["named@market"], true);
  // Being named in settings does not make a plugin installed.
  assert.deepEqual(choosePlugins("[]", ["named@market"], configured), {
    missing: ["named@market"],
  });
});

test("a suppressed entry in the listing means the folder is not trusted yet", () => {
  assert.deepEqual(choosePlugins(listing(["(suppressed)@skills-dir"]), []), { untrusted: true });
});

test("settings give the ids under enabledPlugins, and nothing from a broken file", () => {
  assert.deepEqual(
    settingsPluginIds('{"env":{},"enabledPlugins":{"a@m":true,"b@m":false,"c@m":["1"]}}'),
    ["a@m", "b@m", "c@m"],
  );
  for (const none of ["", " \n", "{}", "\u{FEFF}{}"])
    assert.deepEqual(settingsPluginIds(none), [], none);
  for (const bad of ["{", "[]", "null", "1", '{"enabledPlugins":[]}', '{"enabledPlugins":"a@m"}'])
    assert.equal(settingsPluginIds(bad), undefined, bad);
});

test("flags that would change the child's settings or plugins are found in extraArgs", () => {
  for (const flag of ["--settings", "--plugin-dir", "--plugin-url", "--add-dir"]) {
    assert.equal(refusedClaudeFlag(["--verbose", flag, "x"]), flag);
    assert.equal(refusedClaudeFlag([`${flag}=x`]), flag);
  }
  assert.equal(refusedClaudeFlag(["--setting-sources", "user", "--settings-like"]), undefined);
});

async function claudeWorld(
  t: TestContext,
  fields: AgentDefinition["frontmatter"] = {},
  launch: Record<string, unknown> = {},
) {
  const world = await newWorld(t, {
    settings: settingsWith({ launch: { pluginListTimeoutMs: 1234, ...launch } }),
  });
  world.commands.set("claude", CLAUDE_PATH);
  const deps = {
    ...world.deps,
    asLeaf,
    ownerEnv: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "k", CORE_ONLY_NOT_FORWARDED: "x" },
    claudeRuntime: { nodePath: "/opt/node", mainPath: "/opt/pelegate/src/cli/main.ts" },
  };
  world.svc = new Delegation(deps);
  world.child = "ready";
  world.commandResult = { ok: true, stdout: listing() };
  world.catalog.defs.set("c", definition("c", { harness: "claude", ...fields }));
  const delegate = () => world.svc.delegate({ definition: "c", task: "work" });
  const settings = () => {
    const argv = world.runs[0]!.argv;
    assert.equal(argv.filter((a) => a === "--settings").length, 1);
    assert.ok(argv.includes("--strict-mcp-config"));
    return JSON.parse(argv[argv.indexOf("--settings") + 1]!) as Record<string, unknown>;
  };
  return { world, deps, delegate, settings };
}

test("a claude launch without plugins turns every installed one off in its one settings", async (t) => {
  const { world, delegate, settings } = await claudeWorld(t);
  expectOk(await delegate());
  const written = settings();
  assert.deepEqual(written.enabledPlugins, {
    "tool-a@market": false,
    "tool-b@other": false,
    [EASEL]: false,
  });
  assert.equal(written.syncClaudeAiPlugins, false);
  assert.ok(written.hooks, "pelegate's hooks stay in the same object");

  // The listing was asked of the child's claude, in its folder, with its environment.
  assert.equal(world.commandRuns.length, 1);
  const run = world.commandRuns[0]!;
  assert.equal(run.file, CLAUDE_PATH);
  assert.deepEqual(run.args, ["plugin", "list", "--json"]);
  assert.equal(run.cwd, world.runs[0]!.cwd);
  assert.equal(run.timeoutMs, 1234);
  assert.equal(run.env.ANTHROPIC_API_KEY, "k");
  assert.equal(run.env.CORE_ONLY_NOT_FORWARDED, undefined);
  assert.equal(run.env.PELEGATE_CHILD, undefined);
});

test("a claude launch turns a named plugin on, and asks again each time", async (t) => {
  const { world, delegate, settings } = await claudeWorld(t, { plugins: ["tool-a@market"] });
  expectOk(await delegate());
  assert.deepEqual(settings().enabledPlugins, {
    "tool-a@market": true,
    "tool-b@other": false,
    [EASEL]: false,
  });
  expectOk(await delegate());
  assert.equal(world.commandRuns.length, 2);
});

test("a claude launch is refused, with nothing started, when its plugins cannot be settled", async (t) => {
  const cases = [
    {
      result: { ok: false as const, reason: "it exited with code 1" },
      message:
        /could not be listed.*`claude plugin list --json` in .* failed: it exited with code 1/,
      action: /Run `claude plugin list --json`.*launch\.pluginListTimeoutMs/,
    },
    {
      result: { ok: true as const, stdout: "Installed plugins:" },
      message: /could not be listed.*did not print JSON/,
      action: /update Claude Code/,
    },
    {
      result: { ok: true as const, stdout: listing() },
      plugins: ["absent@market"],
      message: /field plugins: "absent@market" is not installed/,
      action: /claude plugin install.*remove it/,
    },
  ];
  for (const { result, plugins, message, action } of cases) {
    const { world, delegate } = await claudeWorld(t, plugins ? { plugins } : {});
    world.commandResult = result;
    const failure = expectFailure(await delegate(), "launch_failed");
    assert.match(failure.message, message);
    assert.match(failure.action, action);
    assert.equal(world.runs.length, 0);
  }
});

test("a claude launch turns off what the settings files name, and refuses a broken one", async (t) => {
  const { world, delegate, settings } = await claudeWorld(t);
  world.settingsResult = {
    ok: true,
    files: [{ path: "/p/.claude/settings.json", text: '{"enabledPlugins":{"extra@market":true}}' }],
  };
  expectOk(await delegate());
  assert.equal((settings().enabledPlugins as Record<string, boolean>)["extra@market"], false);

  const broken: [Awaited<ReturnType<typeof world.deps.host.readClaudeSettings>>, RegExp][] = [
    [
      { ok: true, files: [{ path: "/p/s.json", text: '{"token":"hidden-value",' }] },
      /settings file \/p\/s\.json is not a JSON settings object/,
    ],
    [
      { ok: false, path: "/p/s.json", reason: "EACCES" },
      /settings file \/p\/s\.json could not be read \(EACCES\)/,
    ],
  ];
  for (const [result, message] of broken) {
    const refused = await claudeWorld(t);
    refused.world.settingsResult = result;
    const failure = expectFailure(await refused.delegate(), "launch_failed");
    assert.match(failure.message, message);
    assert.match(failure.action, /Fix that file/);
    assert.doesNotMatch(JSON.stringify(failure), /hidden-value/);
    assert.equal(refused.world.runs.length, 0);
    await refused.world.assertClean();
  }
});

test("a refused plugin listing leaves nothing behind, the plan disposed", async (t) => {
  const untrusted = { ok: true as const, stdout: listing(["(suppressed)@skills-dir"]) };
  for (const [result, message] of [
    [untrusted, /does not trust .* yet/],
    [{ ok: false as const, reason: "it was killed by SIGTERM" }, /killed by SIGTERM/],
  ] as const) {
    const { world, delegate } = await claudeWorld(t);
    world.commandResult = result;
    assert.match(expectFailure(await delegate(), "launch_failed").message, message);
    assert.equal(world.catalog.plans.length, 1);
    await world.assertClean();
  }
});

test("a claude launch with a flag in extraArgs that changes plugins is refused", async (t) => {
  const { world, delegate } = await claudeWorld(t, {}, { extraArgs: ["--settings={}"] });
  const failure = expectFailure(await delegate(), "launch_failed");
  assert.match(failure.message, /launch\.extraArgs has --settings/);
  assert.match(failure.action, /Remove --settings from launch\.extraArgs/);
  assert.equal(world.commandRuns.length, 0);
  assert.equal(world.runs.length, 0);
  assert.doesNotMatch(failure.action, /additionalDirectories/);

  const added = await claudeWorld(t, {}, { extraArgs: ["--add-dir", "/elsewhere"] });
  assert.match(
    expectFailure(await added.delegate(), "launch_failed").action,
    /Remove --add-dir .* permissions\.additionalDirectories in your Claude Code user settings/,
  );
});

test("a claude launch that would lack the gateway's token is refused before anything runs", async (t) => {
  const { world, deps, delegate } = await claudeWorld(t);
  world.svc = new Delegation({
    ...deps,
    ownerEnv: {
      ...deps.ownerEnv,
      PELEGATE_CHILD: "1",
      ANTHROPIC_BASE_URL: "https://gateway.example",
    },
  });
  const failure = expectFailure(await delegate(), "launch_failed");
  assert.match(failure.message, /Agent c was not started: .*no ANTHROPIC_AUTH_TOKEN/);
  assert.match(failure.action, /Restart the top-level session/);
  assert.doesNotMatch(failure.message + failure.action, /gateway\.example/);
  assert.equal(world.commandRuns.length, 0);
  assert.equal(world.runs.length, 0);
});

test("without launch.cleanEnv the listing also gets the owner's environment", async (t) => {
  const { world, delegate } = await claudeWorld(t, {}, { cleanEnv: false });
  expectOk(await delegate());
  assert.equal(world.commandRuns[0]!.env.CORE_ONLY_NOT_FORWARDED, "x");
});

test("aborting the caller, or a plan that fails, aborts the listing", async (t) => {
  for (const cause of ["caller", "plan"] as const) {
    const { world, deps } = await claudeWorld(t);
    let start!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => (start = resolve));
    world.svc = new Delegation({
      ...deps,
      host: {
        ...deps.host,
        runCommand: (_request, signal) =>
          new Promise((_, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
            start(signal!);
          }),
      },
    });
    if (cause === "plan") world.catalog.planError = new Error("bad definition");
    const caller = new AbortController();
    const outcome = world.svc.delegate({ definition: "c", task: "work" }, caller.signal);
    const listingSignal = await started;
    if (cause === "caller") caller.abort();
    assert.equal((await outcome).ok, false);
    assert.equal(listingSignal.aborted, true, cause);
    assert.equal(world.runs.length, 0);
    await world.assertClean();
  }
});

test("a pi launch lists no plugins", async (t) => {
  const { world } = await claudeWorld(t);
  world.catalog.defs.set("p", definition("p", { harness: "pi" }));
  expectOk(await world.svc.delegate({ definition: "p", task: "work" }));
  assert.equal(world.commandRuns.length, 0);
});
