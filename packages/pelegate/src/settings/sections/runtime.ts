import { ms, section } from "../fields.ts";

export const runtimeSection = section({
  shutdownTimeoutMs: ms({
    default: 10000,
    minimum: 1000,
    maximum: 120000,
    description:
      "Time session shutdown waits for a still-running startup to finish before it alerts and tears the services down anyway.",
  }),
});
