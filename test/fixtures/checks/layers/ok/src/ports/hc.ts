import type { Static, TSchema } from "typebox";
import type { Settings } from "../settings/schema.ts";
export interface HcBackend {
  hello(s: Settings): Promise<void>;
}
export type ToolParams<T extends TSchema> = Static<T>;
export type { Settings } from "../settings/schema.ts";
