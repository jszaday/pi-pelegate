// pi extension for the smoke run: registers a faux model provider whose replies come from the
// pure script in script.ts, so the smoke needs no credentials. Loaded with `-e` by the root and,
// through pelegate's launch.extraArgs, by every child.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFaux } from "./faux-core.ts";
import { decide } from "./script.ts";

export default function smokeFaux(pi: ExtensionAPI): void {
  registerFaux(pi, decide);
}
