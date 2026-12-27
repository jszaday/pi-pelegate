import { createNodeClock } from "../../../../../../packages/pelegate/src/adapters/node-clock.ts";
import * as nodeClock from "../../../../../../packages/pelegate/src/adapters/node-clock.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { performance as perf } from "node:perf_hooks";

export const timer = setTimeout(() => undefined, 1500);
export const poll = setInterval(() => undefined, 10);
export const viaGlobal = globalThis.setTimeout(() => undefined, 5);
export const nap = sleep(20);
export const now = performance.now();
export const aliased = perf.now();
export const hr = process.hrtime();
export const hrBig = process.hrtime.bigint();
export const elapsed = (start: number) => Date.now() - start;
export const elapsedRight = (start: number) => start - Date.now();
export const clock = createNodeClock();
export const viaNamespace = nodeClock.createNodeClock();
