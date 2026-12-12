// /pelegate-settings: every effective setting with its value and where it came from.

import type { CommandCompletion, CommandDef } from "@jszaday/pelegate/ports/tool";
import { FIELDS } from "@jszaday/pelegate/settings/schema";
import { formatSettings } from "@jszaday/pelegate/settings/format";
import type { Issue } from "@jszaday/pelegate/settings/resolve";

const SOURCE_LABEL = {
  default: "default",
  global: "global file",
  project: "project file",
} as const;

const sectionNames = (): string[] => [...new Set(FIELDS.map((f) => f.section))];

const matches = (key: string, prefix: string): boolean => key.startsWith(prefix);

const issueLine = (i: Issue): string => `- ${i.key} (${i.layer}): ${i.message}`;

export const pelegateSettingsCommand: CommandDef = {
  name: "pelegate-settings",
  description:
    "Show every effective pelegate setting with its value and source; optional key prefix filter",
  complete(prefix) {
    const items: CommandCompletion[] = sectionNames()
      .filter((s) => s.startsWith(prefix.trim()))
      .map((s) => ({ value: s, label: s, description: `${s}.* settings` }));
    return items.length === 0 ? null : items;
  },
  async run(args, ctx) {
    const prefix = args.trim();
    const rows = formatSettings(ctx.settings, ctx.resolved.sources).filter((r) =>
      matches(r.key, prefix),
    );
    if (rows.length === 0) {
      return {
        text: `No setting key starts with "${prefix}". Use one of these sections: ${sectionNames().join(", ")}.`,
        level: "warning",
      };
    }
    const lines = rows.map(
      (r) => `${r.key} = ${JSON.stringify(r.value)}  (${SOURCE_LABEL[r.source]})`,
    );
    // A prefix filter shows only the issues about the shown keys; unfiltered shows all.
    const issues = ctx.resolved.issues.filter((i) => prefix === "" || matches(i.key, prefix));
    const text =
      issues.length === 0
        ? lines.join("\n")
        : `${lines.join("\n")}\n\nSettings issues:\n${issues.map(issueLine).join("\n")}`;
    return { text, level: issues.length === 0 ? "info" : "warning" };
  },
};
