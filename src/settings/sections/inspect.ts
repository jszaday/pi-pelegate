import { bytes, lines, section } from "../fields.ts";

export const inspectSection = section({
  lines: lines({
    default: 80,
    minimum: 1,
    maximum: 10000,
    description: "Terminal lines read by inspect_agent.",
  }),
  maxBytes: bytes({
    default: 16384,
    minimum: 1024,
    maximum: 1048576,
    description: "Most bytes inspect_agent returns.",
  }),
});
