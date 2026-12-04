// hc error kinds that mean the core cannot be reached right now (as opposed to a rejected request).
// Shared by delegation and peers so the two services classify an unreachable hc the same way.

export const HC_UNREACHABLE: ReadonlySet<string> = new Set([
  "connect",
  "incompatible",
  "guard",
  "path_too_long",
  "closed",
]);
