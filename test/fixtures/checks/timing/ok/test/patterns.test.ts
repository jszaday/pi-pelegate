const timersP = await import("node:timers/promises");
const { now } = performance;
const start = 0;
const cells = new Int32Array(new SharedArrayBuffer(4));
// pelegate-real-time: the deadline belongs to the real subject
export const lateA = Date.now() < start;
export const lateC = start > new Date().getTime(); // pelegate-real-time: same
export const read = now(); // pelegate-real-time: destructured clock under test
// pelegate-real-time: one annotation covers the whole wrapped statement
export const wrapped = Promise.race([
  timersP.setTimeout(10),
  new Promise((resolve) => setTimeout(resolve, 20)),
]);
export const stamp = new Date().getTime();
export const notADeadline = start < 5;
export const blocking = Atomics.wait(cells, 0, 1);
export const zero = Atomics.wait(cells, 0, 1, 0);
export const forever = Atomics.wait(cells, 0, 0, Infinity);
export const instant = timersP.setTimeout(0);
