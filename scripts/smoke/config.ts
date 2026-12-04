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
