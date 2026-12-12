// Read-side tolerance for stored records (#101): a copy of a schema that accepts unknown extra
// properties on every object, so a record written by a newer pelegate with an added optional field
// is not mistaken for a corrupt file. Every known field keeps its type, required-ness and format.
// Writers keep validating against the original (strict) schema.

import type { TSchema } from "typebox";

const cache = new WeakMap<object, TSchema>();

function relax(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(relax);
  if (node === null || typeof node !== "object") return node;
  const copy: Record<string | symbol, unknown> = {};
  for (const key of Reflect.ownKeys(node)) {
    const value = (node as Record<string | symbol, unknown>)[key];
    copy[key] = key === "additionalProperties" && value === false ? true : relax(value);
  }
  return copy;
}

/** The schema with `additionalProperties: false` lifted everywhere; memoised per input schema. */
export function tolerant(schema: TSchema): TSchema {
  let relaxed = cache.get(schema);
  if (!relaxed) {
    relaxed = relax(schema) as TSchema;
    cache.set(schema, relaxed);
  }
  return relaxed;
}
