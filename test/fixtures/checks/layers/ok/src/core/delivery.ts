import { requestSchema } from "../kinds/request.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { Settings } from "../settings/schema.ts";
export const policy = (_b: HcBackend, _s: Settings) => requestSchema;
