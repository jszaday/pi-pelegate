import { connect } from "node:net";
import type { HcBackend } from "../ports/hc.ts";
export const make = (): HcBackend => ({ hello: async () => void connect });
