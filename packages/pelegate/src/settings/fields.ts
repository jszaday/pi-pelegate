import { Type } from "typebox";

/** Units a numeric tunable can be expressed in; shown in the generated docs. */
export type Unit = "ms" | "B" | "count" | "lines" | "rows" | "cols" | "depth" | "multiplier";

interface NumberField {
  default: number;
  minimum: number;
  maximum: number;
  description: string;
  /** Allow a trusted project `.pi/settings.json` to override this key. */
  po?: true;
}

function integer(unit: Unit, f: NumberField) {
  return Type.Integer({
    default: f.default,
    minimum: f.minimum,
    maximum: f.maximum,
    description: `${f.description} Unit: ${unit}.`,
    unit,
    ...(f.po ? { projectOverridable: true } : {}),
  });
}

export const ms = (f: NumberField) => integer("ms", f);
export const bytes = (f: NumberField) => integer("B", f);
export const count = (f: NumberField) => integer("count", f);
export const lines = (f: NumberField) => integer("lines", f);
export const rows = (f: NumberField) => integer("rows", f);
export const cols = (f: NumberField) => integer("cols", f);
export const depth = (f: NumberField) => integer("depth", f);
export const multiplier = (f: NumberField) => integer("multiplier", f);

export function bool(f: { default: boolean; description: string; po?: true }) {
  return Type.Boolean({
    default: f.default,
    description: f.description,
    ...(f.po ? { projectOverridable: true } : {}),
  });
}

export function str(f: { default: string; description: string; po?: true }) {
  return Type.String({
    default: f.default,
    description: f.description,
    ...(f.po ? { projectOverridable: true } : {}),
  });
}

export function strList(f: {
  default: string[];
  description: string;
  po?: true;
  /** For `name=value` entries: the known names. Loading reports an entry under another. */
  entryNames?: readonly string[];
}) {
  return Type.Array(Type.String(), {
    default: f.default,
    description: f.description,
    ...(f.entryNames ? { entryNames: f.entryNames } : {}),
    ...(f.po ? { projectOverridable: true } : {}),
  });
}

/** Every section is a closed object: unknown keys are reported, never ignored. */
export const section = <T extends Parameters<typeof Type.Object>[0]>(props: T) =>
  Type.Object(props, { additionalProperties: false });
