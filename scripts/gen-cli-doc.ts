import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spliceMarkdown } from "../packages/pelegate/src/cli/help.ts";

const path = fileURLToPath(new URL("../docs/cli.md", import.meta.url));
const next = spliceMarkdown(readFileSync(path, "utf8"));
if (next === undefined) {
  console.error(
    "docs/cli.md has no `<!-- generated:commands -->` ... `<!-- /generated:commands -->` markers. Action: restore them where the command reference belongs.",
  );
  process.exit(1);
}
writeFileSync(path, next);
