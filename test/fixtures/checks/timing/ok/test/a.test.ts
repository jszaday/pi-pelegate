import { setTimeout as sleep } from "node:timers/promises";

// pelegate-real-time: a hang guard, not a timing assertion
export const guard = setTimeout(() => undefined, 5000);
export const poll = setInterval(() => undefined, 10); // pelegate-real-time: polls a real child
export const spent = performance.now(); // pelegate-real-time: measures the subject
// pelegate-real-time: the subject of the test is the real sleep
export const nap = sleep(20);
export const stamp = Date.now();
export const record = { createdAt: Date.now() };
export const deferred = setTimeout(() => undefined, 0);
export const immediate = setTimeout(() => undefined);
export const fake = { setTimeout: (fn: () => void, ms: number) => ({ fn, ms }) };
export const viaFake = fake.setTimeout(() => undefined, 1500);
export const sum = Date.now() + 5;
