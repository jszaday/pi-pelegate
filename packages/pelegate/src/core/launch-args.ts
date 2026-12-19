// The one parser for the model a pi launch argv fixes, and the launch marker a pi child starts with.

/**
 * `--model <token>` or `--model=<token>` in a pi argument list; the last one wins, as in pi.
 * Pass the full argv the child receives (owner model, definition args, then `launch.extraArgs`)
 * so the result is the model the child actually starts with.
 */
export function launchModel(argv: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--model" && i + 1 < argv.length) found = argv[i + 1];
    else if (arg.startsWith("--model=")) found = arg.slice("--model=".length);
  }
  return found;
}

// TODO(#367): remove the launch marker once pi subscribes its interactive mode to the agent before
// it binds extensions at startup. Until then a child's first turn, if started from `session_start`,
// runs before pi's status reporter listens, so pi reports `idle` (OSC 7501) for that whole turn.
/**
 * The positional message a pi child is launched with (#367). pi sends its CLI initial message only
 * once interactive mode has subscribed to the agent, so the child's extension replaces this text in
 * pi's `input` event with the owner's first request, read from the mailbox, and that turn is
 * reported. A constant: it carries nothing of the request. Written to read sensibly if it is ever
 * shown, and to start with neither `-` nor `@` (pi's flags and file arguments).
 */
export const PI_LAUNCH_MARKER = "[pelegate: the first request is read from the mailbox]"; // pelegate-protocol: owner and child of one build agree on it

/** pi's end-of-options separator: every later argument is a positional message. */
const END_OF_OPTIONS = "--"; // pelegate-protocol: pi's argument parser

/**
 * The pi arguments that append the launch marker to `args`, as a positional message after `--`, so a
 * preceding flag that pi does not know cannot take it as its value. When `args` already ends options
 * with `--`, the marker is appended without a second one, which pi would read as a message.
 */
export function withLaunchMarker(args: readonly string[]): string[] {
  return args.includes(END_OF_OPTIONS)
    ? [...args, PI_LAUNCH_MARKER]
    : [...args, END_OF_OPTIONS, PI_LAUNCH_MARKER];
}

/** Whether a pi process's argv carries the launch marker (the child root reads `process.argv`). */
export function hasLaunchMarker(argv: readonly string[]): boolean {
  return argv.includes(PI_LAUNCH_MARKER);
}
