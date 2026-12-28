import { bool, bytes, ms, section, str, strList } from "../fields.ts";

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
  extraArgs: strList({
    default: [],
    description: "Extra pi CLI flags appended to every child launch. Never project-overridable.",
  }),
  approveProject: bool({
    default: true,
    description:
      "Pass --approve to the pi children of an owner that trusts the project, so that they do not ask. A child of an owner that does not trust it is always started with --no-approve. Never project-overridable.",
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
      // The host identifier lives under it; a child gets it whatever this list says (services/launch.ts).
      "XDG_STATE_HOME",
    ],
    description:
      "Environment variable names or simple * globs forwarded from the owner into each child terminal (hc gives children the core's environment, not the caller's). Never project-overridable: it can leak secrets to a child.",
  }),
  startupTimeoutMs: ms({
    default: 300000,
    minimum: 1000,
    maximum: 3600000,
    description:
      "Time the owner waits for a child to report its startup outcome; also the longest a pi child holds its first request for pi's launch turn before sending it directly, and waits for that turn's run to start (renewed while pi is busy) before sending the request again and later records. Must exceed startDiagnosticTimeoutMs.",
  }),
  startDiagnosticTimeoutMs: ms({
    default: 2000,
    minimum: 100,
    maximum: 60000,
    description:
      "Time after which a child that has not reported startup yet gets one diagnostic screen read, logged for the operator (the wait itself continues). Also how often a Claude Code child that has not reported startup is checked for the folder-trust prompt.",
  }),
  statusPollMs: ms({
    default: 75,
    minimum: 25,
    maximum: 5000,
    description:
      "Polling interval for terminal status while the event connection is down, and for the wait between interrupt and kill when stopping an agent (delegation.stopGraceMs).",
  }),
  pluginListTimeoutMs: ms({
    default: 30000,
    minimum: 100,
    maximum: 600000,
    description:
      "Time `claude plugin list --json` may take before a Claude Code child is started. A listing that takes longer refuses the launch, because pelegate could not turn the plugins off.",
  }),
  diagnosticBytes: bytes({
    default: 8192,
    minimum: 256,
    maximum: 1048576,
    description: "Largest raw terminal excerpt included in a startup diagnostic.",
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
