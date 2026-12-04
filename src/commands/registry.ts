// Slash commands, registered by adapters/pi-commands.ts. The lead adds every line at integration
// (amendment A6).

import type { CommandDef } from "../ports/tool.ts";
import { pelegateCommand } from "./pelegate.ts";
import { pelegateSettingsCommand } from "./pelegate-settings.ts";

export const COMMANDS: readonly CommandDef[] = [pelegateCommand, pelegateSettingsCommand];
