// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: reserved coordinator names removed, only the name rule kept.

// Reject ASCII controls explicitly; this pattern is also used in JSON schemas.
export const DEFINITION_NAME_PATTERN = String.raw`^(?!\.{1,2}$)(?!\s)[^\\/\u0000-\u001f\u007f]+(?<!\s)$`;

const DEFINITION_NAME_REGEX = new RegExp(DEFINITION_NAME_PATTERN, "u");

export function isDefinitionName(name: unknown): name is string {
  return typeof name === "string" && DEFINITION_NAME_REGEX.test(name);
}
