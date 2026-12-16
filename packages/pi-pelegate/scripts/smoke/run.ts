// The depth-3 smoke scenario against real pi and a real, private herdr-core (design section 7).
//
// The root pi is asked to have a great-grandchild write a haiku and bubble it up. The scripted
// faux model (script.ts) drives every level: owner -> relay-1 -> relay-2 -> poet. The harness
// sends the prompt with `hc send`, then polls the isolated core and the pi session files until
// the root's final report appears, asserts structure from hc records, mailboxes and session
// files, and always tears down: `hc server stop`, then every recorded pid asserted gone by pid.

import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { SMOKE, SMOKE_BG } from "./config.ts";
import { runBgScenario } from "./bg-scenario.ts";
import { isolatedEnv, pruneKeptRuns, type IsolatedEnv } from "./env.ts";
import { check, entryText, readJsonl, walk, type SessionEntry } from "./files.ts";
import { footerDepths } from "./footer.ts";
import { hcCli, type Hc, type HcTerminal } from "./hc.ts";
import { alive, cmdlineOf, environOf, processTree, reap } from "./procs.ts";
import { piBgSource, resolvePiBg, type PiBg } from "./pibg.ts";
import { extractHaiku, FINAL_PREFIX, haiku, textOf } from "./script.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const WORKTREE = join(here, "..", "..");
export const EXTENSION = join(WORKTREE, "src", "index.ts");
export const FAUX_EXTENSION = join(here, "faux-ext.ts");
export const FAUX_BG_EXTENSION = join(here, "faux-bg-ext.ts");

export interface SmokeResult {
  ok: boolean;
  log: string[];
  /** Failure dump path, when the run failed. */
  dump?: string;
  timings: Record<string, number>;
  error?: string;
}

function which(name: string, env: NodeJS.ProcessEnv): string {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Not in this PATH entry.
    }
  }
  throw new Error(`smoke: ${name} is not on PATH; install it or add its directory to PATH`);
}

/** Writes pi's settings (faux default model), pelegate's settings and the relay definition. */
function writeAgentDir(iso: IsolatedEnv, extraArgs: string[], passthrough: string[]): void {
  const { agentDir } = iso.dirs;
  const settings = {
    defaultProvider: SMOKE.provider,
    defaultModel: SMOKE.model,
    quietStartup: true,
    lastChangelogVersion: "1.8.0",
    pelegate: {
      launch: {
        extraArgs,
        envPassthrough: [...DEFAULTS.launch.envPassthrough, "PELEGATE_TEST", ...passthrough],
      },
    },
  };
  writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
  const agents = join(agentDir, "pelegate", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, `${SMOKE.definition}.md`),
    [
      "---",
      `name: ${SMOKE.definition}`,
      "description: Smoke-test relay that delegates one level down and returns what comes back",
      `agents: [${SMOKE.definition}]`,
      "---",
      "",
      "You relay a task one level down and return the child's answer unchanged.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(agents, `${SMOKE_BG.definition}.md`),
    [
      "---",
      `name: ${SMOKE_BG.definition}`,
      "description: Smoke-test worker that starts a pi-bg background task",
      "---",
      "",
      "You start the background task you are asked to and end your turn.",
      "",
    ].join("\n"),
  );
}

/** The root's session: the only one whose assistant wrote the final report. */
function findRootSession(agentDir: string): { path: string; entries: SessionEntry[] } | undefined {
  for (const path of walk(join(agentDir, "sessions"), ".jsonl")) {
    const entries = readJsonl(path);
    if (
      entries.some(
        (entry) =>
          entry.message?.role === "assistant" && textOf(entry.message).startsWith(FINAL_PREFIX),
      )
    )
      return { path, entries };
  }
  return undefined;
}

interface MailboxInfo {
  dir: string;
  state?: {
    label?: string;
    depth?: number;
    lifecycle?: string;
    terminalId?: string;
    usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
  };
  bootstrap?: { depth?: number; label?: string };
}

function readMailboxes(agentDir: string): MailboxInfo[] {
  const root = join(agentDir, "pelegate", "mailboxes");
  if (!existsSync(root)) return [];
  const read = (path: string) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return undefined;
    }
  };
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = join(root, entry.name);
      return {
        dir,
        state: read(join(dir, "state.json")),
        bootstrap: read(join(dir, "bootstrap.json")),
      };
    });
}

export async function runSmoke(
  options: { log?: (line: string) => void; scenario?: "depth3" | "pi-bg" } = {},
): Promise<SmokeResult> {
  const bg = options.scenario === "pi-bg";
  const lines: string[] = [];
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const mark = (name: string) => (timings[name] = Date.now() - t0);
  const log = (line: string) => {
    const stamped = `[${((Date.now() - t0) / 1000).toFixed(1)}s] ${line}`;
    lines.push(stamped);
    options.log?.(stamped);
  };

  for (const path of pruneKeptRuns(tmpdir(), SMOKE.keepFailedRuns, SMOKE.pruneMinAgeMs, Date.now()))
    log(
      `pruned an old kept run from the temp dir (keeping the newest ${SMOKE.keepFailedRuns} failed runs): ${path}`,
    );
  const iso = isolatedEnv();
  log(`isolated: session=${iso.session} socket=${iso.socket} base=${iso.dirs.base}`);
  // The pi-bg scenario: the task's log path goes to the scripted model and its children.
  const bgLog = join(iso.dirs.work, SMOKE_BG.logFile);
  if (bg) iso.env[SMOKE_BG.logEnv] = bgLog;
  const hc = hcCli(iso.env, which("hc", iso.env));
  const pi = which("pi", iso.env);
  let pibg: PiBg | undefined;

  const seen = new Map<string, HcTerminal>();
  const pids = new Set<number>();
  /** Each process's environment and command line, captured when first seen (children exit early). */
  const environs = new Map<number, { env: Record<string, string>; cmd: string }>();
  const recordPid = (pid: number) => {
    pids.add(pid);
    if (environs.has(pid)) return;
    const env = environOf(pid);
    if (env) environs.set(pid, { env, cmd: cmdlineOf(pid) });
  };
  let corePid: number | undefined;
  let rootAddress: string | undefined;
  let failure: unknown;
  let dump: string | undefined;

  const snapshot = async (): Promise<HcTerminal[]> => {
    const listed = await hc.list(true);
    const full: HcTerminal[] = [];
    for (const t of listed) {
      const record = await hc.json<HcTerminal>(["get", t.address]).catch(() => undefined);
      if (!record) continue;
      full.push(record);
      seen.set(record.address, { ...seen.get(record.address), ...record });
      if (typeof record.pid === "number") recordPid(record.pid);
    }
    if (corePid !== undefined) for (const pid of processTree(corePid)) recordPid(pid);
    return full;
  };

  let tornDown = false;
  const teardown = async (): Promise<string[]> => {
    if (tornDown) return [];
    tornDown = true;
    const problems: string[] = [];
    if (corePid !== undefined) for (const pid of processTree(corePid)) pids.add(pid);
    if (corePid !== undefined) pids.add(corePid);
    await hc.run(["server", "stop"]).then(
      (out) => log(`teardown: hc server stop -> ${out.trim()}`),
      (error: unknown) => problems.push(`hc server stop failed: ${String(error)}`),
    );
    const left = await reap([...pids], SMOKE.timeouts.reapMs, SMOKE.timeouts.pollMs, log);
    if (left.length)
      problems.push(
        `teardown could not verify exit of pids ${left.join(", ")}: ${left.map(cmdlineOf).join(" | ")}`,
      );
    log(
      `teardown: ${pids.size} recorded pids (${[...pids].join(" ")}); alive after reap: ${left.length ? left.join(" ") : "none"}`,
    );
    return problems;
  };
  const onSignal = (signal: NodeJS.Signals) => {
    log(`received ${signal}; tearing down`);
    void teardown().finally(() => {
      log(`kept the temp base for inspection: ${iso.dirs.base}`);
      process.exit(1);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.once("SIGHUP", onSignal);

  try {
    if (bg) {
      pibg = await resolvePiBg(piBgSource(process.env), iso.dirs.base);
      log(`pi-bg: ${pibg.describe} at ${pibg.sha}`);
    }
    writeAgentDir(
      iso,
      bg ? ["-e", FAUX_BG_EXTENSION, "-e", pibg!.entry] : ["-e", FAUX_EXTENSION],
      bg ? [SMOKE_BG.logEnv] : [],
    );
    // 1. Private core.
    await hc.run(["server", "start"], SMOKE.timeouts.serverStartMs);
    const status = await hc.json<{ pid: number; version: string; core: { id: string } }>([
      "server",
      "status",
    ]);
    corePid = status.pid;
    check(
      Number.isInteger(corePid) && alive(corePid),
      `hc server status gave pid ${corePid}, which is not running`,
    );
    const coreEnv = environOf(corePid);
    check(
      coreEnv?.HC_SESSION === iso.session,
      `core pid ${corePid} has HC_SESSION ${coreEnv?.HC_SESSION}, expected ${iso.session}: it is not the isolated core`,
    );
    log(`core started: pid ${corePid}, version ${status.version}, id ${status.core.id}`);
    mark("coreStarted");

    // 2. Root pi in an hc terminal of the private core.
    const run = await hc.json<HcTerminal>([
      "run",
      "--bg",
      "--no-parent",
      "--no-notify",
      "--cwd",
      iso.dirs.work,
      "--label",
      "pelegate.smoke=root",
      "--",
      pi,
      "-ne",
      "-e",
      EXTENSION,
      "-e",
      bg ? FAUX_BG_EXTENSION : FAUX_EXTENSION,
      "--approve",
      "--model",
      `${SMOKE.provider}/${SMOKE.model}`,
    ]);
    rootAddress = run.address;
    log(`root terminal ${rootAddress}`);
    const readyBy = Date.now() + SMOKE.timeouts.rootReadyMs;
    for (;;) {
      const root = await hc.json<HcTerminal>(["get", rootAddress]);
      if (root.status?.state === "idle") break;
      check(
        root.state === "live",
        `root pi exited during startup (state ${root.state}); see the dump for its screen`,
      );
      check(
        Date.now() < readyBy,
        `root pi did not report idle within ${SMOKE.timeouts.rootReadyMs} ms (status ${JSON.stringify(root.status)})`,
      );
      await sleep(SMOKE.timeouts.pollMs);
    }
    mark("rootReady");
    log("root idle; sending the prompt");

    // 3. The scenario.
    if (bg) {
      await runBgScenario({
        hc,
        iso,
        rootAddress,
        log,
        mark,
        snapshot,
        environs,
        logFile: bgLog,
      });
    } else {
      await hc.run(["send", rootAddress, SMOKE.prompt]);
      const doneBy = Date.now() + SMOKE.timeouts.scenarioMs;
      let rootSession: ReturnType<typeof findRootSession>;
      let lastCount = 0;
      // The root footer, sampled each poll: the deepest level each child was shown at (presence).
      const footer = new Map<string, number>();
      const childLabels = SMOKE.labels.slice(1);
      let footerTotal = "";
      for (;;) {
        const screen = await hc.run(["read", rootAddress]).catch(() => "");
        for (const [label, depth] of footerDepths(screen, childLabels, SMOKE.definition))
          footer.set(label, Math.max(footer.get(label) ?? 0, depth));
        footerTotal = /· (\$\d+\.\d{3})/u.exec(screen)?.[1] ?? footerTotal;
        const terminals = await snapshot();
        if (terminals.length !== lastCount) {
          lastCount = terminals.length;
          log(
            `terminals: ${terminals.map((t) => `${t.address}:${t.labels?.["pelegate.label"] ?? t.labels?.["pelegate.smoke"]}:${t.state}`).join(" ")}`,
          );
        }
        rootSession = findRootSession(iso.dirs.agentDir);
        if (rootSession) break;
        check(
          Date.now() < doneBy,
          `the root's final report did not appear within ${SMOKE.timeouts.scenarioMs} ms`,
        );
        await sleep(SMOKE.timeouts.pollMs);
      }
      mark("finalReport");
      log(`final report found in ${rootSession.path}`);
      for (const [index, label] of childLabels.entries())
        check(
          footer.get(label) === index + 1,
          `the root footer never showed ${label} nested at depth ${index + 1} (deepest seen: ${footer.get(label) ?? "never"})`,
        );
      check(footerTotal !== "", "the root footer never showed a usage total in its header");
      log(
        `footer ok: ${childLabels.map((l) => `${l}@${footer.get(l)}`).join(" ")}, total ${footerTotal}`,
      );

      // 4. Structure: four terminals with the right labels and parent links.
      const byLabel = new Map<string, HcTerminal>();
      for (const t of seen.values()) {
        const label = t.labels?.["pelegate.label"];
        if (label) byLabel.set(label, t);
      }
      const root = seen.get(rootAddress);
      check(root, `the root terminal ${rootAddress} was never seen`);
      check(
        seen.size === SMOKE.labels.length,
        `expected ${SMOKE.labels.length} terminals in the isolated core, saw ${seen.size}: ${[...seen.keys()].join(", ")}`,
      );
      let parent = root!;
      const scope = byLabel.get(SMOKE.labels[1])?.labels?.["pelegate.scope"];
      for (const label of SMOKE.labels.slice(1)) {
        const t = byLabel.get(label);
        check(t, `no terminal with pelegate.label=${label} appeared`);
        for (const key of ["pelegate.run", "pelegate.owner", "pelegate.scope"])
          check(t!.labels?.[key], `terminal ${t!.address} (${label}) lacks label ${key}`);
        check(
          t!.labels!["pelegate.scope"] === scope,
          `terminal ${t!.address} (${label}) has scope ${t!.labels!["pelegate.scope"]}, expected ${scope}`,
        );
        check(
          t!.parent === parent.address,
          `terminal ${t!.address} (${label}) has parent ${t!.parent}, expected ${parent.address}`,
        );
        parent = t!;
      }
      log(
        `structure ok: ${SMOKE.labels.map((l, i) => `${l}=${i === 0 ? rootAddress : byLabel.get(l)!.address}`).join(" ")}`,
      );

      // 5. The haiku: the poet's exact text reached the root as a delivered result and the report.
      const poet = byLabel.get(SMOKE.labels[SMOKE.poetDepth])!;
      const expected = haiku(poet.labels!["pelegate.run"]!);
      const texts = rootSession.entries.map(entryText);
      const delivered = texts.filter(
        (text) => text.includes('kind="result"') && extractHaiku(text) === expected,
      );
      check(
        delivered.length > 0,
        `the root never received a result carrying the poet's haiku ${JSON.stringify(expected)}`,
      );
      const final = rootSession.entries.find(
        (entry) =>
          entry.message?.role === "assistant" && textOf(entry.message).startsWith(FINAL_PREFIX),
      )!;
      check(
        extractHaiku(textOf(final.message!)) === expected,
        `the root's final report does not carry the poet's exact haiku: ${textOf(final.message!)}`,
      );
      log(`haiku ok: ${JSON.stringify(expected)}`);

      // 6. Depth: mailbox state and bootstrap, plus the live child environment.
      const mailboxes = readMailboxes(iso.dirs.agentDir);
      for (const [depth, label] of SMOKE.labels.entries()) {
        if (depth === 0) continue;
        const box = mailboxes.find((m) => m.state?.label === label || m.bootstrap?.label === label);
        check(
          box,
          `no mailbox for ${label} under ${join(iso.dirs.agentDir, "pelegate", "mailboxes")}`,
        );
        check(
          box!.bootstrap?.depth === depth,
          `${label}'s bootstrap records depth ${box!.bootstrap?.depth}, expected ${depth}`,
        );
        check(
          box!.state?.depth === depth,
          `${label}'s agent state records depth ${box!.state?.depth}, expected ${depth}`,
        );
        // The faux model reports estimated tokens (and no cost), so every child's usage is above 0.
        const u = box!.state?.usage;
        check(
          u !== undefined && u.input + u.output + u.cacheRead + u.cacheWrite > 0,
          `${label}'s agent state carries no token usage (${JSON.stringify(u)}); the child runtime should publish it on settle`,
        );
      }
      log(
        `mailboxes ok: ${mailboxes.length} under the temp data root (${mailboxes.map((m) => `${m.state?.label}:${m.state?.lifecycle}`).join(" ")})`,
      );

      // 7. Isolation: every process the core ran names only the private socket.
      const depthsSeen: string[] = [];
      for (const [pid, { env, cmd }] of environs) {
        const leaked = Object.entries(env).filter(
          ([, value]) => value.includes("/herdr-core/") && !value.startsWith(iso.dirs.base),
        );
        check(
          !leaked.length,
          `pid ${pid} (${cmd}) references a herdr-core path outside the temp base: ${leaked.map(([k, v]) => `${k}=${v}`).join(" ")}`,
        );
        if (env.HC_TERMINAL_SOCKET)
          check(
            env.HC_TERMINAL_SOCKET === iso.socket,
            `pid ${pid} (${cmd}) has HC_TERMINAL_SOCKET ${env.HC_TERMINAL_SOCKET}, expected ${iso.socket}`,
          );
        if (env.HC_SESSION)
          check(
            env.HC_SESSION === iso.session,
            `pid ${pid} (${cmd}) has HC_SESSION ${env.HC_SESSION}, expected ${iso.session}`,
          );
        const label = [...seen.values()].find((t) => t.pid === pid)?.labels?.["pelegate.label"];
        const depth = label ? SMOKE.labels.indexOf(label as (typeof SMOKE.labels)[number]) : -1;
        if (depth > 0) {
          check(
            env.PELEGATE_DEPTH === String(depth),
            `${label} (pid ${pid}) ran with PELEGATE_DEPTH=${env.PELEGATE_DEPTH}, expected ${depth}`,
          );
          depthsSeen.push(`${label}=${env.PELEGATE_DEPTH}`);
        }
      }
      check(
        depthsSeen.length === SMOKE.poetDepth,
        `captured the environment of ${depthsSeen.length} agent processes (${depthsSeen.join(" ")}), expected ${SMOKE.poetDepth}`,
      );
      log(
        `isolation ok: ${environs.size} process environments checked; PELEGATE_DEPTH ${depthsSeen.join(" ")}`,
      );

      // 8. Close on result: with no stop_agent call, every child terminal ends and is removed by
      // itself within the settings' bound once the root has the haiku.
      const stopCalls = rootSession.entries.filter((entry) =>
        JSON.stringify(entry.message?.content ?? "").includes('"name":"stop_agent"'),
      );
      check(
        SMOKE.rootStops || stopCalls.length === 0,
        `the root called stop_agent ${stopCalls.length} times; this run relies on close on result`,
      );
      const { closeOnResultDelayMs, stopGraceMs, stopVerifyTimeoutMs } = DEFAULTS.delegation;
      const boundMs =
        closeOnResultDelayMs + stopGraceMs + stopVerifyTimeoutMs + SMOKE.timeouts.closeSlackMs;
      const stopBy = Date.now() + boundMs;
      for (;;) {
        const left = (await hc.list(true))
          .map((t) => seen.get(t.address) ?? t)
          .filter((t) => t.labels?.["pelegate.run"]);
        if (!left.length) break;
        check(
          Date.now() < stopBy,
          `child terminals not closed ${boundMs} ms after the final report (closeOnResultDelayMs + stopGraceMs + stopVerifyTimeoutMs + slack): ${left.map((t) => `${t.address}:${t.labels?.["pelegate.label"]}:${t.state}`).join(", ")}`,
        );
        await sleep(SMOKE.timeouts.pollMs);
      }
      mark("childrenStopped");
      log(
        `close ok: all ${SMOKE.labels.length - 1} child terminals closed by themselves, no stop_agent call`,
      );
    }
  } catch (error) {
    failure = error;
    log(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
    dump = await writeDump(hc, iso, seen, rootAddress, lines).catch((e: unknown) => {
      log(`could not write the failure dump: ${String(e)}`);
      return undefined;
    });
  } finally {
    const problems = await teardown();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGHUP", onSignal);
    mark("tornDown");
    for (const problem of problems) log(`TEARDOWN FAILED: ${problem}`);
    if (problems.length && !failure) failure = new Error(problems.join("; "));
    if (!failure) rmSync(iso.dirs.base, { recursive: true, force: true });
    else
      log(
        `kept the temp base for inspection: ${iso.dirs.base} (the newest ${SMOKE.keepFailedRuns} are kept; older ones are removed at the next start)`,
      );
  }
  return {
    ok: !failure,
    log: lines,
    timings,
    ...(dump ? { dump } : {}),
    ...(failure ? { error: failure instanceof Error ? failure.message : String(failure) } : {}),
  };
}

async function writeDump(
  hc: Hc,
  iso: IsolatedEnv,
  seen: Map<string, HcTerminal>,
  rootAddress: string | undefined,
  lines: string[],
): Promise<string> {
  const dir = process.env.PELEGATE_SMOKE_LOG_DIR || join(tmpdir(), SMOKE.logDirName);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${iso.session}.log`);
  const out: string[] = ["# log", ...lines, ""];
  const addresses = new Set([...(rootAddress ? [rootAddress] : []), ...seen.keys()]);
  for (const address of addresses) {
    out.push(`# terminal ${address} ${JSON.stringify(seen.get(address) ?? {})}`);
    const screen = await hc
      .run(["read", address, "--lines", String(SMOKE.dumpLines)])
      .catch((e: unknown) => `(read failed: ${String(e)})`);
    out.push(screen, "");
  }
  for (const box of readMailboxes(iso.dirs.agentDir)) {
    out.push(`# mailbox ${box.dir}`);
    for (const file of walk(box.dir, ".json")) out.push(`## ${file}`, readFileSync(file, "utf8"));
    out.push("");
  }
  for (const session of walk(join(iso.dirs.agentDir, "sessions"), ".jsonl"))
    out.push(`# session ${session}`, readFileSync(session, "utf8"), "");
  writeFileSync(path, out.join("\n"));
  return path;
}
