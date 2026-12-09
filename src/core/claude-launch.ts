// Pure pieces of launching a Claude Code child (design section 4.3, "Claude variant"): the inline
// settings and MCP-config JSON, the argv tail and the trust-prompt matcher. No I/O.

/** Absolute paths the child's hooks and MCP server run: the owner's node and `src/cli/main.ts`. */
export interface ClaudeRuntimePaths {
  nodePath: string;
  mainPath: string;
}

/** The hook timeout in seconds written into the settings; Claude Code hook `timeout` is in seconds. */
const HOOK_TIMEOUT_SECONDS = 3600; // pelegate-protocol: Claude Code hook `timeout` is in seconds
/** How long the Stop hook may take to answer (seconds). */
const STOP_HOOK_TIMEOUT_SECONDS = 30; // pelegate-protocol: Claude Code hook `timeout` is in seconds

/** POSIX single-quoting: hook commands run through `sh`, and paths may hold spaces. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

// TODO(claude-settings-single-source): src/cli/hook.ts `hookSettings` builds the rewake entry
// too (layer rules forbid importing src/cli here); keep the two copies in step.
/** The `--settings` JSON: SessionStart arms `hook rewake`; Stop runs `hook stop`, then `hook rewake`. */
export function claudeSettings(paths: ClaudeRuntimePaths): object {
  const base = `${shellQuote(paths.nodePath)} ${shellQuote(paths.mainPath)}`;
  const rewake = {
    type: "command",
    command: `${base} hook rewake`,
    asyncRewake: true,
    timeout: HOOK_TIMEOUT_SECONDS,
  };
  return {
    hooks: {
      SessionStart: [{ hooks: [rewake] }],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: `${base} hook stop`,
              timeout: STOP_HOOK_TIMEOUT_SECONDS,
            },
            rewake,
          ],
        },
      ],
    },
  };
}

/** The `--mcp-config` JSON: pelegate's tools served by `main.ts mcp`. */
export function claudeMcpConfig(paths: ClaudeRuntimePaths): object {
  return {
    mcpServers: {
      pelegate: { command: paths.nodePath, args: [paths.mainPath, "mcp"] },
    },
  };
}

/** The Claude argv after the executable: session, inline config, tool allowlist, model. */
export function claudeArgs(input: {
  sessionId: string;
  paths: ClaudeRuntimePaths;
  /** Added as `--model` unless the definition args already carry one. */
  ownerModel?: string;
  definitionArgs: readonly string[];
  extraArgs: readonly string[];
}): string[] {
  const modelFromPlan = input.definitionArgs.includes("--model");
  return [
    "--session-id",
    input.sessionId,
    "--settings",
    JSON.stringify(claudeSettings(input.paths)),
    "--mcp-config",
    JSON.stringify(claudeMcpConfig(input.paths)),
    "--strict-mcp-config",
    "--allowedTools",
    "mcp__pelegate__*",
    ...(modelFromPlan || input.ownerModel === undefined ? [] : ["--model", input.ownerModel]),
    ...input.definitionArgs,
    ...input.extraArgs,
  ];
}

/** Environment names a Claude child needs beyond `launch.envPassthrough`: credentials and the shell basics. */
export const CLAUDE_ENV_ALWAYS = ["PATH", "HOME"]; // claude finds its credentials under HOME and its helpers on PATH
export const CLAUDE_ENV_CREDENTIALS = [
  "ANTHROPIC_*",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
];

// TODO(claude-trust-prompt): no flag or setting pre-trusts a folder; the owner detects the dialog by these phrases.
/**
 * Phrases of Claude Code's folder-trust dialog. NOT confirmed against a live run (no flag pre-answers
 * the dialog); a screen matching any of them is reported as a trust prompt.
 */
export const CLAUDE_TRUST_PROMPT_PATTERNS: readonly RegExp[] = [
  /do you trust the files in this folder/i,
  /is this a project you (created or )?trust/i,
  /trust this folder/i,
];

export function looksLikeClaudeTrustPrompt(screen: string): boolean {
  return CLAUDE_TRUST_PROMPT_PATTERNS.some((pattern) => pattern.test(screen));
}
