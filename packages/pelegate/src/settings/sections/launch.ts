import { bool, bytes, count, ms, section, str, strList } from "../fields.ts";

export const launchSection = section({
  piCommand: str({
    default: "pi",
    description: "Executable used to start child pi sessions. Never project-overridable.",
  }),
  claudeCommand: str({
    default: "claude",
    description:
      "Executable used to start child Claude Code sessions (definitions with `harness: claude`). Never project-overridable.",
  }),
  freehandCommand: str({
    default: "freehand",
    description:
      "Executable used to run FreeHand turns for children (definitions with `harness: freehand`). Never project-overridable.",
  }),
  freehandGuardGraceMs: ms({
    default: 2000,
    minimum: 100,
    maximum: 60000,
    description:
      "When a FreeHand driver is killed, how long its guard gives the orphaned FreeHand run to end after each signal (interrupt, then terminate, then kill) before the harder one. Never project-overridable.",
  }),
  freehandOwnerStartTimeoutMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 600000,
    description:
      "How long `pelegate freehand` waits for the FreeHand web server it started to print its address. Never project-overridable.",
  }),
  freehandOwnerRequestTimeoutMs: ms({
    default: 30000,
    minimum: 500,
    maximum: 600000,
    description:
      "How long one request from `pelegate freehand` to its FreeHand server may take before it counts as failed (and a message is retried). Never project-overridable.",
  }),
  freehandOwnerRetryMinMs: ms({
    default: 1000,
    minimum: 50,
    maximum: 60000,
    description:
      "First delay before `pelegate freehand` retries a message the FreeHand session refused or could not be reached for; it doubles up to freehandOwnerRetryMaxMs. The same delays pace the event stream's reconnects. Never project-overridable.",
  }),
  freehandOwnerRetryMaxMs: ms({
    default: 30000,
    minimum: 100,
    maximum: 600000,
    description:
      "Longest delay between retries of a message or of the event stream in `pelegate freehand`. Never project-overridable.",
  }),
  extraArgs: strList({
    default: [],
    description: "Extra pi CLI flags appended to every child launch. Never project-overridable.",
  }),
  approveProject: bool({
    default: true,
    description:
      "Pass --approve to children so a child in an untrusted cwd does not block on the project trust prompt. Never project-overridable.",
  }),
  cleanEnv: bool({
    default: true,
    description:
      "Start children with an exact environment (env -i plus the passthrough and PELEGATE_* variables) because hc merges the core's own environment into children. Never project-overridable.",
  }),
  envPassthrough: strList({
    default: [
      "PATH",
      "HOME",
      "USER",
      "SHELL",
      "LANG",
      "LC_*",
      "TZ",
      "TMPDIR",
      "*_API_KEY",
      "*_BASE_URL",
      "PI_*",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
    ],
    description:
      "Environment variable names or simple * globs forwarded from the owner into each child terminal (hc gives children the core's environment, not the caller's). Never project-overridable: it can leak secrets to a child.",
  }),
  startupTimeoutMs: ms({
    default: 300000,
    minimum: 1000,
    maximum: 3600000,
    description:
      "Time the owner waits for a child to report its startup outcome. Must exceed startDiagnosticTimeoutMs.",
  }),
  startDiagnosticTimeoutMs: ms({
    default: 2000,
    minimum: 100,
    maximum: 60000,
    description:
      "Time after which a child that has not reported startup yet gets one diagnostic screen read, logged for the operator (the wait itself continues).",
  }),
  statusPollMs: ms({
    default: 75,
    minimum: 25,
    maximum: 5000,
    description: "Polling interval for terminal status while the event connection is down.",
  }),
  sessionRetryMs: ms({
    default: 250,
    minimum: 10,
    maximum: 10000,
    description: "Delay between attempts to find the child's session file.",
  }),
  sessionRetries: count({
    default: 8,
    minimum: 1,
    maximum: 100,
    description: "Attempts to find the child's session file before giving up.",
  }),
  diagnosticBytes: bytes({
    default: 8192,
    minimum: 256,
    maximum: 1048576,
    description: "Largest raw terminal excerpt included in a startup diagnostic.",
  }),
  sessionHeaderMaxBytes: bytes({
    default: 1048576,
    minimum: 4096,
    maximum: 16777216,
    description: "Largest pi session-file header read when identifying a session.",
  }),
  readChunkBytes: bytes({
    default: 4096,
    minimum: 512,
    maximum: 1048576,
    description: "Chunk size when reading files incrementally.",
  }),
  keepTerminalEnv: strList({
    default: [
      "HC_TERMINAL_ID",
      "HC_TERMINAL_SOCKET",
      "HC_SESSION",
      "HC_SCOPE",
      "TERM",
      "TERM_PROGRAM",
      "TERM_PROGRAM_VERSION",
    ],
    description:
      "Variables hc itself puts in every terminal that a clean-environment launch (cleanEnv) keeps, because the child needs them to prove its identity and to draw its screen. HC_TERMINAL_ID, HC_TERMINAL_SOCKET and TERM are always kept; any other name is kept only when the owner's environment has it too. Never project-overridable.",
  }),
});
