import { FIELDS } from "./schema.ts";

const cell = (s: string) => s.replaceAll("|", "\\|");

/** Markdown for docs/settings.md, generated from the schema. */
export function renderSettingsDoc(): string {
  const out = [
    "# pelegate settings",
    "",
    "Generated from `src/settings/schema.ts` by `npm run docs:settings`; do not edit by hand.",
    "",
    'Settings live under the `pelegate` key of pi\'s global `settings.json`. A trusted project `.pi/settings.json` may override only the keys marked "project" below.',
    "",
  ];
  const header = ["key", "default", "min", "max", "unit", "project", "description"];
  const rows = FIELDS.map((f) => {
    const sc = f.schema;
    return [
      `\`${f.key}\``,
      `\`${JSON.stringify(f.default)}\``,
      String(sc.minimum ?? ""),
      String(sc.maximum ?? ""),
      sc.unit ?? "",
      f.projectOverridable ? "yes" : "no",
      cell(sc.description ?? ""),
    ];
  });
  // Pad columns the way oxfmt does, so `format:check` accepts the generated file as is.
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i]!)).join(" | ")} |`;
  out.push(line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line));
  return `${out.join("\n")}\n`;
}
