// Test-only constants for the opt-in smoke run (scripts/smoke.ts). Not product settings: they
// live here, outside src/, so the literal check does not apply.

export const SMOKE = {
  /** Depth of the agent that writes the haiku: owner (0) -> relay-1 -> relay-2 -> poet (3). */
  poetDepth: 3,
  /** Labels the scripted model gives each depth, index = depth of the launched agent. */
  labels: ["root", "relay-1", "relay-2", "poet"] as const,
  /** Definition the scripted owner and relays delegate to (written into the temp agent dir). */
  definition: "smoke-relay",
  /**
   * False (the real run): the root reports as soon as the haiku arrives and calls no stop_agent;
   * every child terminal must close by itself (delegation.closeOnResult). True: the root stops its
   * child explicitly first (the stop_agent path, covered by test/smoke/script.test.ts).
   */
  rootStops: false,
  provider: "smoke-faux",
  model: "scripted",
  sessionPrefix: "pelegate-smoke-",
  sessionRandBytes: 3,
  tmpPrefix: "pgs-",
  /**
   * A failed run keeps its temp base for diagnosis (about 19,000 files each). Each run start removes
   * the oldest kept bases beyond this many, so repeated failures cannot fill a tmpfs's inodes (#225).
   */
  keepFailedRuns: 5,
  /**
   * A base younger than this is never pruned: it may belong to a run still going (a run ends within
   * timeouts.totalMs plus teardown, so this is several times that).
   */
  pruneMinAgeMs: 900_000,
  /** herdr-core's sun_path limit (108 bytes including the trailing NUL). */
  socketPathMaxBytes: 107,
  prompt:
    "Spawn a child who spawns a child who spawns a child who writes a haiku, then bubbles it up, then report the great-grandchild's haiku back to me.",
  timeouts: {
    /** Whole run, enforced by the CLI and the test. */
    totalMs: 180_000,
    /** One hc CLI call. */
    hcCallMs: 15_000,
    serverStartMs: 15_000,
    /** Root pi reporting idle after launch. */
    rootReadyMs: 30_000,
    /** Prompt sent until the root's final report is in its session file. */
    scenarioMs: 120_000,
    /**
     * Slack on top of the settings' own bound (closeOnResultDelayMs + stopGraceMs +
     * stopVerifyTimeoutMs) for the last child terminal to go after the final report: hc and
     * polling latency.
     */
    closeSlackMs: 5_000,
    /** Processes gone after `hc server stop` (then SIGKILL by pid, then this again). */
    reapMs: 10_000,
    pollMs: 250,
  },
  /** Lines of `hc read` kept per terminal in a failure dump. */
  dumpLines: 200,
  /** Failure dumps go to $PELEGATE_SMOKE_LOG_DIR, else this directory under os.tmpdir(). */
  logDirName: "pelegate-smoke-logs",
} as const;

/** The pi-bg scenario (scripts/smoke-pi-bg.ts; script-bg.ts, bg-scenario.ts). */
export const SMOKE_BG = {
  definition: "smoke-bg",
  /** Label the scripted root gives the child that starts the background task. */
  label: "worker",
  prompt: "Delegate a worker that starts a background task and ends its turn, then stop it.",
  task: "Start one background task with bash and run_in_background, then end your turn.",
  /** Env var that carries the task's log path from the harness to the scripted model (and its child). */
  logEnv: "PI_SMOKE_BG_LOG",
  logFile: "bg-clean-exit.log",
  /** The task's TERM trap writes this to the log. */
  cleanExit: "clean-exit",
  /** A no-op word at the start of the task's command, to find its process by command line. */
  marker: "pelegate-smoke-bg-task",
  /** Where the pi-bg source comes from; read from the environment of the smoke command. */
  pibg: {
    pathEnv: "PELEGATE_SMOKE_PIBG_PATH",
    refEnv: "PELEGATE_SMOKE_PIBG_REF",
    urlEnv: "PELEGATE_SMOKE_PIBG_URL",
    defaultRef: "main",
    defaultUrl: "https://github.com/jszaday/pi-bg",
    /** `git clone` and `npm ci` of a cloned pi-bg. */
    cloneMs: 180_000,
  },
  timeouts: {
    /** Prompt sent until the root's final report is in its session file. */
    scenarioMs: 120_000,
    /** Child terminals gone after the final report. */
    closeMs: 15_000,
  },
} as const;
