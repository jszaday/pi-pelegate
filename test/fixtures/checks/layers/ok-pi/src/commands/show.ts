import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HcBackend } from "pelegate/ports/hc";
import { NOT_USER_APPROVAL_NOTICE } from "pelegate/presentation/format";
export const show = (_p: ExtensionAPI, _b: HcBackend) => NOT_USER_APPROVAL_NOTICE;
