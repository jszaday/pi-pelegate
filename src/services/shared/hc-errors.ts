// Structural recognition of the backend's HcError (ports/hc.ts): services may not import backend/.

import type { HcError, HcErrorKind } from "../../ports/hc.ts";

export function isHcError(error: unknown): error is HcError {
  return error instanceof Error && error.name === "HcError";
}

/** True for an HcError of one of `kinds`. */
export function isHcErrorKind(error: unknown, ...kinds: HcErrorKind[]): boolean {
  return isHcError(error) && kinds.includes(error.kind);
}
