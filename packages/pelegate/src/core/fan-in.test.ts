import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULTS } from "../settings/schema.ts";
import {
  admitFanIn,
  admitPrefix,
  newFanInBudget,
  releaseFanIn,
  utf8Bytes,
  type DeliveryBudget,
} from "./fan-in.ts";

const settings = DEFAULTS.mailbox;
const KB = 1024; // test-only

/** Two sources draining into one shared budget, as herdsman's fan-in test does. */
function drain(
  budget: DeliveryBudget,
  size: number,
  perSource: number,
): { admitted: number; budget: DeliveryBudget } {
  let admitted = 0;
  let current = budget;
  for (let i = 0; i < perSource; i++) {
    const r = admitFanIn(current, size, settings);
    if (!r.admitted) break;
    current = r.budget;
    admitted++;
  }
  return { admitted, budget: current };
}

test("two sources share the record cap (oracle: herdsman recipient-fan-in.test.ts)", () => {
  const cap = settings.fanInScanLimit;
  const first = drain(newFanInBudget(), 1, cap - 12);
  const second = drain(first.budget, 1, cap - 12);
  assert.equal(first.admitted, cap - 12);
  assert.equal(second.admitted, 12, "the second source gets only what is left");
  assert.equal(admitFanIn(second.budget, 1, settings).admitted, false);
});

test("two sources share the byte cap; the first record always fits", () => {
  const big = 200 * KB;
  const first = drain(newFanInBudget(), big, 20);
  const second = drain(first.budget, big, 20);
  assert.deepEqual([first.admitted, second.admitted], [1, 0]);
  // Negative control: an oversized first record is still admitted, so a lone big record is never starved.
  assert.equal(admitFanIn(newFanInBudget(), settings.fanInMaxBytes * 2, settings).admitted, true);
});

test("a fresh budget per boundary admits again", () => {
  const half = 100 * KB;
  const a = drain(newFanInBudget(), half, 1);
  const b = drain(a.budget, half, 1);
  assert.deepEqual([a.admitted, b.admitted], [1, 1]);
  const fresh = drain(newFanInBudget(), half, 1);
  assert.notEqual(fresh.budget, b.budget);
  assert.equal(fresh.admitted, 1);
});

test("admitFanIn does not mutate the budget it was given", () => {
  const start = newFanInBudget();
  const r = admitFanIn(start, 10, settings);
  assert.deepEqual(start, { count: 0, bytes: 0 });
  assert.deepEqual(r.budget, { count: 1, bytes: 10 });
  const refused = admitFanIn(r.budget, settings.fanInMaxBytes, settings);
  assert.equal(refused.admitted, false);
  assert.equal(refused.budget, r.budget);
});

test("releaseFanIn gives a slot back and never goes negative", () => {
  const { budget } = admitFanIn(newFanInBudget(), 10, settings);
  assert.deepEqual(releaseFanIn(budget, 10), { count: 0, bytes: 0 });
  assert.deepEqual(releaseFanIn(newFanInBudget(), 10), { count: 0, bytes: 0 });
});

test("admitPrefix stops at the first refusal", () => {
  const sizes = [100 * KB, 100 * KB, 100 * KB, 1];
  const { admitted } = admitPrefix(newFanInBudget(), sizes, settings);
  assert.equal(admitted, 2, "the trailing small record may not jump the refused one");
});

test("utf8Bytes counts bytes, not characters", () => {
  assert.equal(utf8Bytes("abc"), 3);
  assert.equal(utf8Bytes("é"), 2);
});
