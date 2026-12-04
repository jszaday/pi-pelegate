import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { HcBackend } from "../ports/hc.ts";
import { requestSchema } from "../kinds/request.ts";
export const tool = (_p: ExtensionAPI, _b: HcBackend) => [Type.String(), requestSchema];
