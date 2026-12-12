// Registers CommandDefs with pi as slash commands and shows each result to the user.

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { CommandContext, CommandDef } from "@jszaday/pelegate/ports/tool";

/** The part of pi's ExtensionAPI this adapter uses. */
export type PiCommandHost = Pick<ExtensionAPI, "registerCommand">;

export interface CommandCallInfo {
  pi: ExtensionCommandContext;
}

/**
 * Register `defs`. Each result is shown with `ctx.ui.notify` at its level. A thrown error (a bug,
 * or `makeCtx` reporting that the runtime is not ready) is shown as an error notice that names the
 * command, so the user is never left without feedback.
 */
export function registerAll<C extends CommandContext>(
  pi: PiCommandHost,
  defs: readonly CommandDef<C>[],
  makeCtx: (info: CommandCallInfo) => C,
): readonly string[] {
  const names = defs.map((d) => d.name);
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate !== undefined)
    throw new Error(
      `command "/${duplicate}" appears twice in the pelegate command registry; remove the duplicate registry line`,
    );
  for (const def of defs) {
    const complete = def.complete;
    pi.registerCommand(def.name, {
      description: def.description,
      ...(complete
        ? {
            getArgumentCompletions: (prefix: string) => {
              const items = complete(prefix);
              return items ? items.map((i) => ({ ...i })) : null;
            },
          }
        : {}),
      async handler(args, ctx) {
        try {
          const result = await def.run(args, makeCtx({ pi: ctx }), ctx.signal);
          ctx.ui.notify(result.text, result.level);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`/${def.name} failed: ${message}`, "error");
        }
      },
    });
  }
  return names;
}
