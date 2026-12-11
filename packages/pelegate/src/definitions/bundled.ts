import { fileURLToPath } from "node:url";

/** Directory of the bundled agent definitions; in a built package it is copied next to the code. */
export const BUNDLED_AGENTS_DIR = fileURLToPath(new URL("./agents", import.meta.url));
