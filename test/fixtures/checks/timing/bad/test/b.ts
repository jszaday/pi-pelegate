import * as timers from "node:timers/promises";

export const wait = () => timers.scheduler.wait(50);
export const tick = () => timers.setTimeout(10);
