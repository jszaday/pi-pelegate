import { readFileSync } from "node:fs";
import { Type } from "typebox";
export const load = (p: string) => ({ schema: Type.String(), text: readFileSync(p, "utf8") });
export type Settings = { a: string };
