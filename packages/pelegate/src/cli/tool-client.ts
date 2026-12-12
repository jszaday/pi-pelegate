// `pelegate tool [<name> --json -]`: the shell face of an owner's tools (docs/cli.md, "Owner tools
// from bash"). It reads the tool's arguments as JSON on stdin, hands them to the owner runtime over
// the Unix socket the owner's host advertises in its shell environment, prints the result, and
// maps every way that can fail to an exit code with a cause and an action. Pure over injected
// dependencies: the socket, stdin and the environment come from the composition root.
//
// Exit codes: 0 the tool ran; 1 the tool reported an error (its text is on stderr); 2 the owner
// could not be reached or refused this caller; 64 the command or its input is wrong.
// The call is never retried: a tool call has effects, and a connection that died midway may have run it.

import {
  TOOL_SOCKET_ENV,
  TOOL_TOKEN_ENV,
  ToolTransportError,
  type ToolErrorCode,
  type ToolRequest,
  type ToolResponse,
} from "../adapters/tool-protocol.ts";

import { EXIT_OK, EXIT_SERVICE, EXIT_TOOL_ERROR, EXIT_USAGE } from "./run.ts";

const EXIT_UNREACHABLE = EXIT_SERVICE;
const EXIT_BAD_INPUT = EXIT_USAGE;

export interface ToolClientCommand {
  /** Absent: list the served tools. */
  tool?: string;
  /** `--json -` was given: the arguments are on stdin. */
  json: boolean;
}

export interface ToolClientDeps {
  env: Readonly<Record<string, string | undefined>>;
  readStdin(): Promise<string>;
  /** Sends one request; throws `ToolTransportError` when no response arrives. */
  call(socketPath: string, request: ToolRequest): Promise<ToolResponse>;
  out(text: string): void;
  err(text: string): void;
}

const say = (text: string): string => `pelegate tool: ${text}`;

/** Server refusals, by code: the exit code, with the message the server wrote (cause and action). */
const REFUSAL_EXIT: Readonly<Record<ToolErrorCode, number>> = {
  auth: EXIT_UNREACHABLE,
  timeout: EXIT_UNREACHABLE,
  unknown_tool: EXIT_BAD_INPUT,
  bad_request: EXIT_BAD_INPUT,
  too_large: EXIT_BAD_INPUT,
};

function transportMessage(error: ToolTransportError, socketPath: string): string {
  switch (error.failure) {
    case "not_found":
      return say(
        `the owner is not listening: ${socketPath} does not exist, so the owner session stopped or never served tools. Action: tell the user the owner is gone; do not retry until it is started again.`,
      );
    case "refused":
      return say(
        `${socketPath} exists but nothing accepts connections, so the owner process died and left it behind. Action: tell the user the owner is gone; do not retry until it is started again.`,
      );
    case "denied":
      return say(
        `permission denied opening ${socketPath}: it belongs to another user or is not accessible to this one. Action: run the command as the user who runs the owner.`,
      );
    case "closed":
      return say(
        `the owner closed the connection before it answered, so it may have stopped mid-call and the call may or may not have run. Action: check the effect (for example with list_agents) before repeating it.`,
      );
    case "protocol":
      return say(
        `the owner's reply was not understood (${error.message}). Action: check that the owner and this pelegate are the same version.`,
      );
    default:
      return say(
        `could not talk to the owner at ${socketPath} (${error.message}). Action: check that the owner is running, then try again.`,
      );
  }
}

/** The arguments object in `stdin`; blank means none. */
function parseArgsJson(
  stdin: string,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  if (stdin.trim() === "") return { ok: true, args: {} };
  let value: unknown;
  try {
    value = JSON.parse(stdin);
  } catch (error) {
    return {
      ok: false,
      message: say(
        `stdin is not valid JSON (${(error as Error).message}). Action: pipe one JSON object, for example \`echo '{"label":"a"}' | pelegate tool <name> --json -\`; use a quoted heredoc (\`<<'EOF'\`) for text with quotes.`,
      ),
    };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return {
      ok: false,
      message: say(
        "stdin must be one JSON object (the tool's arguments), not a string, number, list or null. Action: wrap the arguments in {} with their names.",
      ),
    };
  return { ok: true, args: value as Record<string, unknown> };
}

export async function runToolClient(
  command: ToolClientCommand,
  deps: ToolClientDeps,
): Promise<number> {
  const socketPath = deps.env[TOOL_SOCKET_ENV];
  const token = deps.env[TOOL_TOKEN_ENV];
  if (socketPath === undefined || socketPath === "" || token === undefined || token === "") {
    deps.err(
      say(
        `${TOOL_SOCKET_ENV} and ${TOOL_TOKEN_ENV} are not both set, so this shell does not belong to an owner session that serves tools. Action: run this from the shell of an owner session started by its launcher, which sets them; do not run it by hand.`,
      ),
    );
    return EXIT_UNREACHABLE;
  }
  let args: Record<string, unknown> | undefined;
  if (command.tool !== undefined) {
    const parsed = parseArgsJson(await deps.readStdin());
    if (!parsed.ok) {
      deps.err(parsed.message);
      return EXIT_BAD_INPUT;
    }
    args = parsed.args;
  }
  const request: ToolRequest =
    command.tool === undefined ? { token, list: true } : { token, tool: command.tool, args: args! };
  let response: ToolResponse;
  try {
    response = await deps.call(socketPath, request);
  } catch (error) {
    deps.err(
      error instanceof ToolTransportError
        ? transportMessage(error, socketPath)
        : say(
            `unexpected failure: ${error instanceof Error ? error.message : String(error)}. Action: report this to the user.`,
          ),
    );
    return EXIT_UNREACHABLE;
  }
  if (!response.ok) {
    deps.err(say(`the owner refused the call (${response.code}): ${response.message}.`));
    return REFUSAL_EXIT[response.code];
  }
  if (response.isError) {
    deps.err(response.text);
    return EXIT_TOOL_ERROR;
  }
  deps.out(response.text);
  return EXIT_OK;
}
