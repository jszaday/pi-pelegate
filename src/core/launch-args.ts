// The one parser for the model a pi launch argv fixes.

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
