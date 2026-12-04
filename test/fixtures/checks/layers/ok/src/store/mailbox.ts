import { mkdirSync } from "node:fs";
import { requestSchema } from "../kinds/request.ts";
export const open = (dir: string) => (mkdirSync(dir), requestSchema);
