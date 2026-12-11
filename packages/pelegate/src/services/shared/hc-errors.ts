// Structural recognition of the backend's HcError (ports/hc.ts): services may not import backend/.

import type { HcError, HcErrorKind } from "../../ports/hc.ts";

export function isHcError(error: unknown): error is HcError {
  return error instanceof Error && error.name === "HcError";
}

/** True for an HcError of one of `kinds`. */
export function isHcErrorKind(error: unknown, ...kinds: HcErrorKind[]): boolean {
  return isHcError(error) && kinds.includes(error.kind);
}

/** hc error kinds meaning the core cannot be reached right now, as opposed to a rejected request. */
const HC_UNREACHABLE: ReadonlySet<HcErrorKind> = new Set<HcErrorKind>([
  "connect",
  "incompatible",
  "guard",
  "path_too_long",
  "closed",
]);

/** True when `kind` (any string, so loosely typed errors work) is an unreachable-hc kind. */
export const isHcUnreachableKind = (kind: string | undefined): boolean =>
  kind !== undefined && (HC_UNREACHABLE as ReadonlySet<string>).has(kind);
