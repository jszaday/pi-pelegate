// Shared builders for the store tests: settings overrides, valid records and a temp workspace.

import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KINDS } from "../../src/kinds/registry.ts";
import type {
  AgentState,
  BootstrapRecord,
  RequestRecord,
  ResultRecord,
  StartupOutcome,
} from "../../src/ports/records.ts";
import { DEFAULTS, type Settings } from "../../src/settings/schema.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { FakeClock } from "./fake-clock.ts";

export const RUN_ID = "11111111-1111-4111-8111-111111111111";

/** Defaults with `patch` merged one level deep: `{ mailbox: { retentionMs: 3600000 } }`. */
export function settingsWith(
  patch: { [S in keyof Settings]?: Partial<Settings[S]> } = {},
): Settings {
  const settings = structuredClone(DEFAULTS) as Record<string, Record<string, unknown>>;
  // Tests drive the poll by advancing one base interval, so it must not back off while they idle.
  settings.mailbox!.watchFallbackPollMaxMs = DEFAULTS.mailbox.watchFallbackPollMs;
  for (const [section, values] of Object.entries(patch)) Object.assign(settings[section]!, values);
  return settings as unknown as Settings;
}

/** A uuid whose last group is `n`, for hand-numbered records. */
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function request(n: number, text = `task ${n}`): RequestRecord {
  return {
    version: 1,
    id: uuid(n),
    runId: RUN_ID,
    ownerSessionId: "owner-session",
    scopeId: "scope-session",
    label: "worker",
    createdAt: 1700000000000 + n,
    kind: "request",
    text,
  };
}

export function result(n: number, requestId: string, text = `answer ${n}`): ResultRecord {
  return {
    version: 1,
    id: uuid(n),
    runId: RUN_ID,
    ownerSessionId: "owner-session",
    scopeId: "scope-session",
    label: "worker",
    createdAt: 1700000000000 + n,
    kind: "result",
    requestId,
    piSessionId: "child-session",
    outcome: "completed",
    text,
    completedAt: 1700000000000 + n,
  };
}

export function agentState(patch: Partial<AgentState> = {}): AgentState {
  return {
    version: 1,
    runId: RUN_ID,
    ownerSessionId: "owner-session",
    scopeId: "scope-session",
    label: "worker",
    piSessionId: "child-session",
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: "running",
    updatedAt: 1700000000000,
    ...patch,
  };
}

export function bootstrap(): BootstrapRecord {
  return {
    version: 1,
    pelegateVersion: "0.0.0-test",
    runId: RUN_ID,
    ownerSessionId: "owner-session",
    scopeId: "scope-session",
    label: "worker",
    depth: 1,
    definition: "scout",
    allowedDefinitions: ["scout"],
    settings: { mailbox: { protocolLimitBytes: 1048576 } },
  };
}

export const startupReady = (): StartupOutcome => ({
  version: 1,
  runId: RUN_ID,
  ownerSessionId: "owner-session",
  scopeId: "scope-session",
  label: "worker",
  at: 1700000000000,
  status: "ready",
});

export interface StoreWorkspace {
  dir: string;
  mailboxRoot: string;
  peersRoot: string;
  locksDir: string;
  clock: FakeClock;
  settings: Settings;
  store: FileMailboxStore;
  cleanup(): void;
}

export function storeWorkspace(settings: Settings = settingsWith()): StoreWorkspace {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-store-"));
  const clock = new FakeClock(1700000000000);
  const mailboxRoot = join(dir, "mailboxes");
  const peersRoot = join(dir, "peers");
  const locksDir = join(dir, "locks");
  const store = new FileMailboxStore({
    mailboxRoot,
    peersRoot,
    locksDir,
    kinds: KINDS,
    settings: () => settings,
    clock,
  });
  return {
    dir,
    mailboxRoot,
    peersRoot,
    locksDir,
    clock,
    settings,
    store,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Records the path of every `fs.readFileSync` call whose path ends with `suffix` (for example
 * `processed-owner.json`), until `stop()`. For tests that count how often a file is read.
 */
export function countReads(t: TestContext, suffix: string): { reads: string[]; stop(): void } {
  const reads: string[] = [];
  const original = fs.readFileSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (String(args[0]).endsWith(suffix)) reads.push(String(args[0]));
    return original(...args);
  });
  syncBuiltinESMExports();
  return {
    reads,
    stop() {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    },
  };
}

/**
 * Makes `fs.readFileSync` throw `EIO` for `file` while `failing()` holds, until `stop()` or the end
 * of the test. `thrown()` says how often it threw, so a test can prove the read was attempted.
 */
export function failReads(
  t: TestContext,
  file: string,
  failing: () => boolean = () => true,
): { thrown(): number; stop(): void } {
  const stop = () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.after(stop);
  const original = fs.readFileSync as (...args: unknown[]) => unknown;
  let thrown = 0;
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (String(args[0]) === file && failing()) {
      thrown += 1;
      throw Object.assign(new Error(`EIO: i/o error, open '${file}'`), { code: "EIO" });
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  return { thrown: () => thrown, stop };
}
