import { Type } from "typebox";
import type { HcBackend } from "../ports/hc.ts";
import type { Settings } from "../settings/schema.ts";
export const requestSchema = Type.Object({ id: Type.String() });
export type Uses = [HcBackend, Settings];
