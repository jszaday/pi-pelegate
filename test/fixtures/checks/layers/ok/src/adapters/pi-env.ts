import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
export const env = (_pi: ExtensionAPI) => ({ id: process.env.HC_TERMINAL_ID, f: readFileSync });
