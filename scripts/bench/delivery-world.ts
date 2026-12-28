// How long a person waits on the parts of a delegation pelegate controls, and how many messages a
// burst of results costs the owner (#388). Not a scenario itself; scenarios/delivery-latency.ts
// reports it.
//
// Everything pelegate owns is the tree's own code on the real clock with the shipped settings: the
// owner side as the owner roots build it (owner-world.ts), the stores, the journal and its
// follower, and in each child a real ChildRuntime. The edges are scripted: a fake hc, and a child
// session (the lifecycle tests' own) that answers when the scenario says so. `terminal.run`
// starts the child's runtime on the next event loop turn, in this process, over a store
// and a journal series that are not the owner's (one of each for all children), so there is no pi
// start-up time in the figures.
//
// A round runs these steps, each on fresh children; the owner closes a child whose result it has
// delivered (`delegation.closeOnResult`), and the next step starts once those children are gone.
// Each situation has a sample name of its own, so a wait that only one of them pays is not lost
// among the samples of another:
//   lone       one child: `delegate`, from the call to the child ready with no other agent live,
//              then `lone`, from its result written to its notice handed to the host.
//   sibling    two children: `delegate`, `delegate-sibling` (the second, while the first works),
//              `sibling` (the first settles while the second works) and `last` (then the second
//              settles, by now alone).
//   burst      three children settle in the same turn.
//   staggered  three children settle STAGGER_MS apart, inside one notice window: each result is
//              discovered on its own, so only the window can merge them.
// The last two count messages. Every message the host is handed is counted for the step whose
// results it carries (`other` when it carries none), so one that arrives late or twice counts too.
//
// What the times hold. `delegate` is mostly one sleep of `launch.statusPollMs` (75 ms): the owner
// looks for the child's startup record at that interval and the child here is ready well inside the
// first one, so its start-up work shows only once it outlasts a poll. A result's time is the
// journal follower's wake-up, about 10 ms where fs.watch reports appends (Linux). macOS reports
// none to a file held open (#329), so there it is mostly the wait for the follower's next poll, up
// to `mailbox.watchFallbackPollMs` (1 s).
//
// `fakeClock` runs the same steps on a FakeClock: time moves only when the world advances it (the
// `drive` and `noticed` pumps), so which window a result lands in, and how long a wait lasts in
// fake time, no longer depend on how busy the machine is. The files still change in real time, so
// the world advances one follower poll at a time and waits (bounded) for the owner's reads between
// polls. The times are then fake: the same steps judged by compareLatency show an added delay
// exactly, not a measurement of this machine.
//
// Parameters: JSON in PELEGATE_BENCH_DELIVERY (run.ts passes the environment to its children).
import { assertHealthy, loadOwnerModules, ownerParts, SRC, SUPPORT } from "./owner-world.ts";

export const DELIVERY_ENV = "PELEGATE_BENCH_DELIVERY";
export const TIMED_STEPS = ["lone", "sibling"] as const;
export const COUNTED_STEPS = ["burst", "staggered"] as const;
const STEPS = [...TIMED_STEPS, ...COUNTED_STEPS] as const;
export type Step = (typeof STEPS)[number];

export interface DeliveryParams {
  rounds: number;
  /**
   * How long a child works before it settles. It must outlast the owner's reads of the child's
   * start and the early-wake limit after them (`journal.wakeMinIntervalMs`), as any real assignment
   * does, or that limit shows up in the first sample.
   */
  workMs: number;
  steps: readonly Step[];
  /** Negative control: hold every launch and every owner notice this long inside the measured path. */
  addedDelayMs: number;
  /** Override `mailbox.noticeCoalesceMs` (0 turns coalescing off) and `mailbox.watchFallbackPollMs`. */
  noticeCoalesceMs?: number;
  watchFallbackPollMs?: number;
  /** Run on a fake clock the world advances (see the top of this file); the times are fake time. */
  fakeClock?: boolean;
}

/** Children in the burst and staggered steps. */
const BURST = 3;
/** Time between two results of the staggered step: two of them fit well inside one notice window. */
const STAGGER_MS = 120;
/** Fake clock: the longest real wait for the owner's reads after one follower poll. */
const NOTICE_QUIET_MS = 300;
/** Quiet time after a step, for the owner's follow-up reads (`ui.statusReloadCoalesceMs`, 50 ms). */
const REST_MS = 170;

const DEFAULTS: DeliveryParams = {
  rounds: 5,
  workMs: 300,
  steps: STEPS,
  addedDelayMs: 0,
};

/** The parameters that override a `mailbox` setting of the same name. */
const OVERRIDES: readonly string[] = ["noticeCoalesceMs", "watchFallbackPollMs"];

/** The defaults (one round at smoke size), overridden by JSON in PELEGATE_BENCH_DELIVERY. */
export function deliveryParams(smoke: boolean | undefined): DeliveryParams {
  const raw = process.env[DELIVERY_ENV];
  let given: Record<string, unknown> = {};
  if (raw !== undefined && raw !== "") {
    try {
      given = JSON.parse(raw) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `${DELIVERY_ENV} is not JSON (${(error as Error).message}); pass an object such as {"rounds":10}.`,
      );
    }
  }
  const p = { ...DEFAULTS, ...(smoke ? { rounds: 1 } : {}), ...given } as DeliveryParams;
  const whole = (key: string, value: unknown, least: number): void => {
    if (!Number.isInteger(value) || (value as number) < least)
      throw new Error(
        `${DELIVERY_ENV}: ${key} must be a whole number >= ${least}, got ${JSON.stringify(value)}; give one, or leave ${key} out for its default.`,
      );
  };
  for (const [key, value] of Object.entries(p)) {
    if (key === "rounds") whole(key, value, 1);
    else if (key === "workMs" || key === "addedDelayMs" || OVERRIDES.includes(key))
      whole(key, value, 0);
    else if (key === "fakeClock") {
      if (typeof value !== "boolean")
        throw new Error(
          `${DELIVERY_ENV}: fakeClock must be true or false, got ${JSON.stringify(value)}.`,
        );
    } else if (key !== "steps")
      throw new Error(
        `${DELIVERY_ENV}: unknown parameter ${key}; use ${[...Object.keys(DEFAULTS), ...OVERRIDES].join(", ")}.`,
      );
    else if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((s) => STEPS.includes(s as Step))
    )
      throw new Error(
        `${DELIVERY_ENV}: steps must be a list of ${STEPS.join(", ")}, got ${JSON.stringify(value)}.`,
      );
  }
  return p;
}

/** The longest any single wait lasts before the run fails: a bound on a hang, not a pace. */
const CEILING_MS = 30_000;
const PI_PATH = "/opt/pi/bin/pi";

// pelegate-real-time: the real-clock mode measures real waits; the fake-clock mode uses it only to pace its pump.
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `ready`; used only between measurements and for conditions nothing announces. */
async function until(
  ready: () => boolean,
  what: string,
  problems: string[],
  pump?: () => Promise<void>,
): Promise<void> {
  // pelegate-real-time: a hang guard on a condition nothing announces, not a pace.
  const deadline = performance.now() + CEILING_MS;
  while (!ready()) {
    // pelegate-real-time: the same hang guard.
    if (performance.now() > deadline)
      throw new Error(
        `delivery-world: ${what} did not happen within ${CEILING_MS} ms. Problems logged: ${problems.slice(0, 3).join(" | ") || "none"}`,
      );
    await (pump?.() ?? sleep(5));
  }
}

export interface DeliveryFigures {
  /** Milliseconds, one entry per sample. */
  latencyMs: Record<string, number[]>;
  /** Messages the host was handed, by step, summed over the rounds. */
  messages: Record<string, number>;
  problems: string[];
}

interface Child {
  label: string;
  runtime: any;
  session: any;
  alive: boolean;
  /** When its result was durable in the mailbox (the store's append returned). */
  writtenAt?: number;
  /** Its runtime's start, once launched. */
  started?: Promise<void>;
}

export async function measureDelivery(
  ctx: { tree: string; tmpDir: string },
  p: DeliveryParams,
): Promise<DeliveryFigures | { skipped: string }> {
  const m = await loadOwnerModules(ctx.tree, {
    childRuntime: `${SRC}/services/child-runtime.ts`,
    envReader: `${SRC}/adapters/env-reader.ts`,
    ...(p.fakeClock === true ? { fakeClock: `${SUPPORT}/fake-clock.ts` } : {}),
    lifecycle: `${SUPPORT}/lifecycle-world.ts`,
  });
  if (m.skipped !== undefined) return { skipped: m.skipped };

  const settings = structuredClone(m.schema.DEFAULTS);
  for (const [key, value] of Object.entries(p))
    if (OVERRIDES.includes(key) && value !== undefined) settings.mailbox[key] = value;
  const fake = p.fakeClock === true;
  // pelegate-real-time: the real-clock mode is the measurement; the fake-clock mode does not use it.
  const clock = fake ? new m.fakeClock.FakeClock(Date.now()) : m.nodeClock.createNodeClock();
  // pelegate-real-time: stamps of the real-clock measurement.
  const stamp = fake ? (): number => clock.now() : (): number => performance.now();
  const owner = ownerParts(m, { tmpDir: ctx.tmpDir, settings, clock });
  const { problems } = owner;
  const childJournal = owner.processJournal("bench-children", clock);
  const childStore = owner.processStore(clock, childJournal);

  // ---- the children: a runtime per pelegate `terminal.run`, ended when hc says it finished ----
  const children = new Map<string, Child>();
  const hc = new m.fakeHc.FakeHc({
    now: () => clock.now(),
    coreId: "bench-core",
    programFor: (argv: readonly string[]) => (argv.includes(PI_PATH) ? "pi" : "plain"),
  });
  const run = hc.run.bind(hc);
  hc.run = async (params: any, signal?: AbortSignal) => {
    if (p.addedDelayMs > 0) await (fake ? clock.sleep(p.addedDelayMs) : sleep(p.addedDelayMs));
    const terminal = await run(params, signal);
    const sessionId = params.argv[params.argv.indexOf("--session-id") + 1];
    const parsed = m.envReader.parseChildIdentity(params.env, {
      sessionId,
      cwd: params.cwd,
      agentDir: owner.agentDir,
      dataRoot: owner.dataRoot,
      terminalId: terminal.address,
    });
    if (!parsed.ok) throw new Error(`delivery-world: ${parsed.error.message}`);
    const session = new m.lifecycle.LifecycleChildSession(hc, terminal.address, sessionId);
    const child: Child = {
      label: parsed.value.child.label,
      session,
      alive: true,
      runtime: undefined,
    };
    const store = new Proxy(childStore, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop !== "append") return value.bind(target);
        return async (mailbox: string, kind: string, record: unknown) => {
          const out = await value.call(target, mailbox, kind, record);
          if (kind === "result") child.writtenAt = stamp();
          return out;
        };
      },
    });
    child.runtime = new m.childRuntime.ChildRuntime({
      ...owner.common,
      identity: parsed.value,
      store,
      evidence: owner.stores.evidence,
      hc,
      session,
    });
    children.set(terminal.address, child);
    setImmediate(() => {
      child.started = child.runtime.start().catch((error: unknown) => {
        problems.push(`error: child ${child.label} did not start: ${String(error)}`);
      });
    });
    return terminal;
  };
  hc.subscribe({}, (item: any) => {
    if (item.kind !== "event") return;
    if (item.event.type !== "finished" && item.event.type !== "removed") return;
    const child = children.get(item.event.terminal);
    if (!child?.alive) return;
    child.alive = false;
    void child.runtime.stop();
  });

  // ---- the owner and its host ----
  const messages: { at: number; content: string }[] = [];
  let heard = (): void => undefined;
  const definition = m.lifecycle.definition("scout");
  const side = owner.side({
    hc,
    notifier: {
      deliver(notice: { content: string }, onDelivered?: () => void) {
        messages.push({ at: stamp(), content: notice.content });
        onDelivered?.();
        heard();
      },
      alert: (text: string) => problems.push(`alert: ${text}`),
    },
    catalog: {
      list: async () => ({ definitions: [definition], warnings: [] }),
      get: async () => definition,
      plan: async () => ({ args: [], dispose: async () => undefined }),
    },
    deps: {
      host: {
        resolveCommand: async () => PI_PATH,
        pathKind: async () => "directory",
        runCommand: async () => ({ ok: true, stdout: "[]" }),
        readClaudeSettings: async () => ({ ok: true, files: [] }),
      },
      env: { PATH: "/usr/bin" },
      extensionPath: "/opt/pelegate/src/index.ts",
      claudeMainPath: "/nonexistent",
    },
  });
  if (p.addedDelayMs > 0) {
    const deliver = side.coalescer.deliver.bind(side.coalescer);
    side.coalescer.deliver = (...args: unknown[]) =>
      // pelegate-real-time: the negative control holds real time on the real clock.
      void (fake ? clock : globalThis).setTimeout(() => deliver(...args), p.addedDelayMs);
  }

  // ---- the fake clock's pump: time moves only here ----
  /** The results whose notices the owner has taken up (fake clock only). */
  const discovered = new Set<string>();
  if (fake) {
    const take = side.coalescer.deliver.bind(side.coalescer);
    side.coalescer.deliver = (notice: { content: string }, ...rest: unknown[]) => {
      for (const marker of notice.content.match(/\[delivery-[a-z]+-\d+\]/g) ?? [])
        discovered.add(marker);
      return take(notice, ...rest);
    };
  }
  /** Fake clock: lets every launched child's runtime finish starting, with no time passing. */
  const started = async (): Promise<void> => {
    for (const child of children.values()) await child.started;
  };
  /**
   * Fake clock: awaits `promise` while advancing time one `step` at a time, each only after the
   * children have started, so a wait on a poll (the owner's look for a startup record) costs fake
   * time and never depends on how soon a real file operation finishes.
   */
  const drive = async <T>(promise: Promise<T>, step: number): Promise<T> => {
    if (!fake) return promise;
    let over = false;
    const end = (): void => void (over = true);
    promise.then(end, end);
    // pelegate-real-time: a hang guard on the pump.
    const deadline = performance.now() + CEILING_MS;
    while (!over) {
      await started();
      await Promise.race([promise.catch(() => undefined), sleep(1)]);
      if (over) break;
      // pelegate-real-time: the same hang guard.
      if (performance.now() > deadline)
        throw new Error(
          `delivery-world: a step did not finish within ${CEILING_MS} ms. Problems logged: ${problems.slice(0, 3).join(" | ") || "none"}`,
        );
      await clock.advanceAsync(step);
    }
    return promise;
  };
  /** The time a step lets pass: fake time is advanced, real time is waited. */
  const pass = (ms: number): Promise<void> => (fake ? clock.advanceAsync(ms) : sleep(ms));
  /**
   * Fake clock: lets follower polls pass, one `watchFallbackPollMs` at a time, until the owner has
   * taken up these results. Between two polls it waits for real file work to end (the owner's read
   * of the journal), up to NOTICE_QUIET_MS, so time moves with the owner's work and not with how
   * long the work takes. Polls are the only discovery path on this clock: a write announces itself
   * through the writer's journal timer, which is fake too.
   */
  const noticed = async (markers: string[]): Promise<void> => {
    if (!fake) return;
    const seen = (): boolean => markers.every((marker) => discovered.has(marker));
    // pelegate-real-time: a hang guard.
    const deadline = performance.now() + CEILING_MS;
    while (!seen()) {
      // pelegate-real-time: the same hang guard.
      if (performance.now() > deadline)
        throw new Error(
          `delivery-world: the owner did not take up ${markers.join(", ")} within ${CEILING_MS} ms. Problems logged: ${problems.slice(0, 3).join(" | ") || "none"}`,
        );
      await clock.advanceAsync(settings.mailbox.watchFallbackPollMs);
      // pelegate-real-time: bounded wait for the owner's file reads after a poll, ending as soon as it has the result.
      for (let waited = 0; waited < NOTICE_QUIET_MS && !seen(); waited += 2) await sleep(2);
    }
  };

  // ---- what a step does ----
  const latencyMs: Record<string, number[]> = {};
  const sample = (name: string, ms: number): void => void (latencyMs[name] ??= []).push(ms);
  let results = 0;

  const delegate = async (): Promise<Child> => {
    const out: any = await drive(
      side.delegation.delegate({ definition: "scout", task: "bench task" }),
      settings.launch.statusPollMs,
    );
    if (!out.ok) throw new Error(`delivery-world: delegate failed: ${out.error.message}`);
    return children.get(out.value.terminalId)!;
  };
  /** One delegation at a time, or a sample would hold its wait for the others' reservations. */
  const timedDelegate = async (name: string): Promise<Child> => {
    const began = stamp();
    const child = await delegate();
    sample(name, stamp() - began);
    return child;
  };
  const work = (): Promise<void> => pass(p.workMs);
  /** Settles the child; resolves once its result is written, with a wait for the owner's message. */
  const finish = async (
    step: Step,
    child: Child,
  ): Promise<(() => Promise<number>) & { marker: string }> => {
    const marker = `[delivery-${step}-${++results}]`;
    child.session.settle({ aborted: false, finalText: marker });
    await drive(child.runtime.whenIdle(), 10);
    if (child.writtenAt === undefined)
      throw new Error(`delivery-world: ${child.label} settled without writing its result`);
    const arrivedAt = (): Promise<number> =>
      new Promise((resolve, reject) => {
        // pelegate-real-time: a hang guard on the wait for the host's message, not a pace.
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `delivery-world: the result of ${child.label} did not reach the host within ${CEILING_MS} ms. Problems logged: ${problems.slice(0, 3).join(" | ") || "none"}`,
              ),
            ),
          CEILING_MS,
        );
        const check = (): void => {
          const found = messages.find((n) => n.content.includes(marker));
          if (found === undefined) return;
          clearTimeout(timer);
          heard = () => undefined;
          resolve(found.at - child.writtenAt!);
        };
        heard = check;
        check();
      });
    // Fake clock: the wait for the message is pumped, one follower poll at a time.
    const arrived = (): Promise<number> => drive(arrivedAt(), settings.mailbox.watchFallbackPollMs);
    return Object.assign(arrived, { marker });
  };
  /** Fake clock: once the owner has taken up the results, lets the notice window pass. */
  const flush = async (arrivals: { marker: string }[]): Promise<void> => {
    if (!fake) return;
    await noticed(arrivals.map((a) => a.marker));
    await clock.advanceAsync(settings.mailbox.noticeCoalesceMs + 1);
  };
  /** Between steps: every child is closed and the owner's follow-up reads are over. */
  const rest = async (): Promise<void> => {
    await until(
      () => [...children.values()].every((c) => !c.alive),
      "the owner closing its finished children",
      problems,
      fake ? () => clock.advanceAsync(10) : undefined,
    );
    await pass(REST_MS);
  };
  const team = async (): Promise<Child[]> => {
    const kids = await Promise.all(Array.from({ length: BURST }, delegate));
    await work();
    return kids;
  };
  const steps: Record<Step, () => Promise<void>> = {
    async lone() {
      const only = await timedDelegate("delegate");
      await work();
      sample("lone", await (await finish("lone", only))());
      await rest();
    },
    async sibling() {
      const first = await timedDelegate("delegate");
      const second = await timedDelegate("delegate-sibling");
      await work();
      sample("sibling", await (await finish("sibling", first))());
      await work();
      sample("last", await (await finish("sibling", second))());
      await rest();
    },
    async burst() {
      const kids = await team();
      const arrivals = await Promise.all(kids.map((kid) => finish("burst", kid)));
      await flush(arrivals);
      for (const arrived of arrivals) await arrived();
      await rest();
    },
    async staggered() {
      const arrivals: Awaited<ReturnType<typeof finish>>[] = [];
      for (const kid of await team()) {
        if (arrivals.length > 0) await pass(STAGGER_MS);
        arrivals.push(await finish("staggered", kid));
        await noticed([arrivals[arrivals.length - 1]!.marker]);
      }
      await flush(arrivals);
      for (const arrived of arrivals) await arrived();
      await rest();
    },
  };

  const abort = new AbortController();
  try {
    // An earlier session used this data root: its first announced write created the journal. On a
    // root with none, the owner finds the first result only at its next follower poll
    // (mailbox.watchFallbackPollMs), once in the root's life.
    const earlier = {
      runId: crypto.randomUUID(),
      ownerSessionId: "bench-earlier",
      scopeId: "bench-earlier",
      label: "done",
    };
    await childStore.append(childStore.locate(earlier.scopeId, earlier.label), "request", {
      ...earlier,
      version: 1,
      id: crypto.randomUUID(),
      createdAt: clock.now(),
      kind: "request",
      text: "earlier task",
    });
    childJournal?.notices.flush();
    await side.start(abort.signal);
    for (let i = 0; i < p.rounds; i++) for (const step of p.steps) await steps[step]();
  } finally {
    abort.abort();
    await side.stopServices();
    await side.coalescer.stop();
    for (const child of children.values()) await child.runtime.stop();
    childJournal?.close();
    owner.journal?.close();
  }
  assertHealthy("delivery-latency", problems);
  // Counted after the stop, which hands over anything still queued.
  const counted: Record<string, number> = {};
  for (const { content } of messages) {
    const step = /\[delivery-([a-z]+)-\d+\]/.exec(content)?.[1] ?? "other";
    counted[step] = (counted[step] ?? 0) + 1;
  }
  return { latencyMs, messages: counted, problems };
}
