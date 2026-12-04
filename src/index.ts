import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LOADED = Symbol.for("pelegate.loaded");

export default function pelegate(_pi: ExtensionAPI): void {
  const g = globalThis as Record<symbol, unknown>;
  if (g[LOADED]) return;
  g[LOADED] = true;
}
