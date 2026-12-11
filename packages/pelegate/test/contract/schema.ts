// OpenRPC fixture access and ajv validators for the contract tests.

import { readFileSync } from "node:fs";
import { Ajv, type ValidateFunction } from "ajv";

interface OpenRpcParam {
  name: string;
  required?: boolean;
  schema: unknown;
}
interface OpenRpcMethod {
  name: string;
  params: OpenRpcParam[];
  result: { name: string; schema: unknown };
}
export interface OpenRpcDoc {
  methods: OpenRpcMethod[];
  components: { schemas: Record<string, any> };
}

export const fixture: OpenRpcDoc = JSON.parse(
  readFileSync(new URL("../fixtures/hc.openrpc.json", import.meta.url), "utf8"),
);

// The fixture uses `format: uint16` and similar; they carry no validation here, only ranges do.
const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
const cache = new Map<string, ValidateFunction>();

export function methodOf(name: string): OpenRpcMethod {
  const method = fixture.methods.find((m) => m.name === name);
  if (!method) throw new Error(`method ${name} is not in test/fixtures/hc.openrpc.json`);
  return method;
}

function compile(key: string, schema: object): ValidateFunction {
  let fn = cache.get(key);
  if (!fn) {
    fn = ajv.compile({ ...schema, components: fixture.components });
    cache.set(key, fn);
  }
  return fn;
}

/** Schema for a by-name params object: known names only, required ones present. */
export function paramsValidator(method: string): ValidateFunction {
  const m = methodOf(method);
  return compile(`params:${method}`, {
    type: "object",
    properties: Object.fromEntries(m.params.map((p) => [p.name, p.schema])),
    required: m.params.filter((p) => p.required).map((p) => p.name),
    additionalProperties: false,
  });
}

export function resultValidator(method: string): ValidateFunction {
  return compile(`result:${method}`, methodOf(method).result.schema as object);
}

export function errorsOf(fn: ValidateFunction): string {
  return JSON.stringify(fn.errors);
}
