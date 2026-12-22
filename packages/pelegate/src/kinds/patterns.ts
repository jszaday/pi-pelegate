// The id and label formats, apart from the schemas in common.ts that use them: a module that only
// checks a string (adapters/env-reader.ts, which every CLI and hook process loads) must not load
// typebox for it (#149).

/** Lowercase canonical UUID, as IdGen.uuid() produces, without anchors. */
export const UUID_BODY = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID_PATTERN = `^${UUID_BODY}$`;

/** Agent label, as in herdsman's AGENT_LABEL_PATTERN. */
export const LABEL_PATTERN = "^[a-z][a-z0-9_-]{0,31}$";

/** Hex sha256 digest. */
export const SHA256_PATTERN = "^[0-9a-f]{64}$";
