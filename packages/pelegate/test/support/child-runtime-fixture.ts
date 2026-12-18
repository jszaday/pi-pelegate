// The child-runtime test fixture, shared by the child-runtime test files (#296).
import assert from "node:assert/strict";
import { type TestContext } from "node:test";
import {
  childIdentity,
  OWNER_SESSION_ID,
  SCOPE_ID,
  ScriptedChildSession,
  serviceWorld,
  TEST_VERSION,
} from "./service-harness.ts";
import type {
  AgentState,
  BootstrapRecord,
  ResultRecord,
  SteerRecord,
} from "../../src/ports/records.ts";
import type { InjectMode, SelfIdentity, SettledInfo } from "../../src/ports/runtime.ts";
import type { ChildStartup } from "../../src/ports/services.ts";
import { serializeSettings } from "../../src/settings/resolve.ts";
import type { Settings } from "../../src/settings/schema.ts";
import { ChildRuntime, type ChildRuntimeDeps } from "../../src/services/child-runtime.ts";
import { agentLabels } from "../../src/services/shared/hc-labels.ts";
import { ENVELOPE_NOTICE } from "../../src/services/shared/envelope.ts";

export const RUN = "11111111-1111-4111-8111-111111111111";
export const LABEL = "worker";

/** A session whose next `failSends` injections throw, as pi does when it rejects a message. */
export class FlakySession extends ScriptedChildSession {
  failSends = 0;
  override sendUserMessage(text: string, mode: InjectMode): void {
    if (this.failSends > 0) {
      this.failSends -= 1;
      throw new Error("pi rejected the message");
    }
    super.sendUserMessage(text, mode);
  }
}

export interface Faults {
  /** Fail the next N `append("result", ...)` calls. */
  appendResult: number;
  appendError?: Error;
  /** Fail the next N `writeState` calls. */
  writeState: number;
  putText: number;
  /** Count of `append("result", ...)` calls, failed or not. */
  resultAppends: number;
  /** Fail the next N `writeStartup` calls. */
  writeStartup: number;
  /** When set, `putText` waits for it, and `putTextEntered` resolves once one is waiting. */
  putTextGate?: Promise<void>;
  putTextEntered?: () => void;
}

export interface Options {
  settings?: Settings;
  localSettings?: Settings;
  session?: ScriptedChildSession;
  terminalLabels?: Record<string, string>;
  noTerminal?: boolean;
  bootstrap?: Partial<BootstrapRecord> | null;
  state?: Partial<AgentState>;
  identity?: Partial<SelfIdentity>;
  contract?: Partial<NonNullable<SelfIdentity["child"]>>;
  expectedModel?: () => string | undefined;
  noRequest?: boolean;
  deps?: Partial<ChildRuntimeDeps>;
  start?: boolean;
}

export async function fixture(t: TestContext, options: Options = {}) {
  const w = serviceWorld({ settings: options.settings });
  const mailbox = w.store.locate(SCOPE_ID, LABEL);
  const term = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels:
      options.terminalLabels ??
      agentLabels({
        runId: RUN,
        ownerSessionId: OWNER_SESSION_ID,
        scopeId: SCOPE_ID,
        label: LABEL,
      }),
    outlive_parent: true,
    no_notify: true,
  });
  // What the owner does before launch: claim, write bootstrap and the starting state, release.
  const release = w.store.claim(mailbox);
  if (options.bootstrap !== null)
    w.store.writeBootstrap(mailbox, {
      version: 1,
      pelegateVersion: TEST_VERSION,
      runId: RUN,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: LABEL,
      depth: 1,
      definition: "scout",
      allowedDefinitions: ["scout"],
      settings: serializeSettings(w.settings),
      ...options.bootstrap,
    });
  w.store.writeState(mailbox, {
    version: 1,
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    coreId: "core-1",
    piSessionId: "owner-guess",
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: "starting",
    updatedAt: w.clock.now(),
    ...options.state,
  });
  release();

  const faults: Faults = {
    appendResult: 0,
    writeState: 0,
    putText: 0,
    resultAppends: 0,
    writeStartup: 0,
  };
  const store = new Proxy(w.store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "append")
        return (mb: string, kind: string, record: unknown) => {
          if (kind === "result") faults.resultAppends += 1;
          if (kind === "result" && faults.appendResult > 0) {
            faults.appendResult -= 1;
            throw faults.appendError ?? new Error("disk full");
          }
          return (value as Function).call(target, mb, kind, record);
        };
      if (prop === "writeStartup")
        return (mb: string, outcome: unknown) => {
          if (faults.writeStartup > 0) {
            faults.writeStartup -= 1;
            throw new Error("startup.json is read-only");
          }
          return (value as Function).call(target, mb, outcome);
        };
      if (prop === "writeState")
        return (mb: string, state: unknown) => {
          if (faults.writeState > 0) {
            faults.writeState -= 1;
            throw new Error("state.json is read-only");
          }
          return (value as Function).call(target, mb, state);
        };
      return (value as Function).bind(target);
    },
  });
  const evidence = new Proxy(w.evidence, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "putText")
        return async (name: string, content: string) => {
          if (faults.putTextGate) {
            faults.putTextEntered?.();
            await faults.putTextGate;
          }
          if (faults.putText > 0) {
            faults.putText -= 1;
            throw new Error("evidence store is full");
          }
          return (value as Function).call(target, name, content);
        };
      return (value as Function).bind(target);
    },
  });

  const session = options.session ?? w.childSession();
  const identity = childIdentity(
    {
      ...(options.noTerminal ? {} : { terminalId: term.address }),
      ...options.identity,
    },
    { mailbox, runId: RUN, label: LABEL, ...options.contract },
  );
  const deps: ChildRuntimeDeps = {
    ...w.deps,
    settings: options.localSettings ?? w.settings,
    identity,
    store: store as typeof w.store,
    evidence: evidence as typeof w.evidence,
    hc: w.hc,
    session,
    ...(options.expectedModel ? { expectedModel: options.expectedModel } : {}),
    ...options.deps,
  };
  const rt = new ChildRuntime(deps);
  t.after(async () => {
    await rt.stop();
    w.cleanup();
  });

  let n = 0;
  const base = () => ({
    version: 1 as const,
    id: w.ids.uuid(),
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    createdAt: w.clock.now() + n++,
  });
  const send = {
    async request(text: string, attachments?: ResultRecord["attachments"]): Promise<string> {
      const r = {
        ...base(),
        kind: "request" as const,
        text,
        ...(attachments ? { attachments } : {}),
      };
      await w.store.append(mailbox, "request", r);
      return r.id;
    },
    async steer(requestId: string, text: string): Promise<SteerRecord> {
      const r = { ...base(), kind: "steer" as const, requestId, text };
      await w.store.append(mailbox, "steer", r);
      return r;
    },
    async interrupt(requestId: string, text: string): Promise<string> {
      const r = { ...base(), kind: "interrupt" as const, requestId, text };
      await w.store.append(mailbox, "interrupt", r);
      return r.id;
    },
    async reply(requestId: string, askId: string, text: string): Promise<string> {
      const r = { ...base(), kind: "reply" as const, requestId, askId, text };
      await w.store.append(mailbox, "reply", r);
      return r.id;
    },
  };
  const firstRequest = options.noRequest ? undefined : await send.request("do the thing");
  const startup: ChildStartup | undefined = options.start === false ? undefined : await rt.start();
  return {
    w,
    rt,
    mailbox,
    session,
    term,
    faults,
    send,
    firstRequest: firstRequest!,
    startup: startup!,
    deps,
    state: () => w.store.readState(mailbox)!,
    results: () => w.store.list(mailbox, ["result"]).map((s) => s.record),
    asks: () => w.store.list(mailbox, ["ask"]).map((s) => s.record),
    owner: () => w.store.list(mailbox, ["ownerMessage"]).map((s) => s.record),
    /** Settles the session and waits for the runtime to finish handling it. */
    async settle(info: SettledInfo = { aborted: false, finalText: "all done" }) {
      session.settle(info);
      await rt.whenIdle();
    },
  };
}

export const ready = (s: ChildStartup): string => {
  assert.equal(s.status, "ready", JSON.stringify(s));
  return (s as { requestId: string }).requestId;
};

export function assertEnvelope(text: string, kind: string): void {
  assert.ok(text.startsWith(`<pelegate from="owner" kind="${kind}">\n${ENVELOPE_NOTICE}\n`), text);
  assert.ok(text.endsWith("\n</pelegate>"));
  assert.equal(text.match(/<\/pelegate>/gi)?.length, 1, "exactly one closing tag");
  assert.equal(text.match(/<pelegate/gi)?.length, 1, "exactly one opening tag");
}
