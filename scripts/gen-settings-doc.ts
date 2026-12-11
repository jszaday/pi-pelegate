import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderSettingsDoc } from "../packages/pelegate/src/settings/doc.ts";

writeFileSync(fileURLToPath(new URL("../docs/settings.md", import.meta.url)), renderSettingsDoc());
