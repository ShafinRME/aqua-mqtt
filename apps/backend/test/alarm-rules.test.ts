import assert from "node:assert/strict";
import { test } from "node:test";
import { decideAlarms } from "../src/alarm-rules.ts";

const ph = { low: 6.5, high: 8.5, deadband: 0.1 };
const decide = (recent: (number | null)[], active: string[] = [], limits: Parameters<typeof decideAlarms>[0] = ph) =>
  decideAlarms(limits, recent, new Set(active));
const nothing = { open: [], close: [] };

test("three bad readings in a row start an alarm", () => {
  assert.deepEqual(decide([6.4, 6.3, 6.4]), { open: ["low"], close: [] });
  assert.deepEqual(decide([8.6, 8.7, 8.6]), { open: ["high"], close: [] });
  assert.deepEqual(decide([null, null, null]), { open: ["sensor_fault"], close: [] });
});
test("one or two bad readings do not", () => {
  assert.deepEqual(decide([6.4]), nothing);
  assert.deepEqual(decide([6.4, 6.4]), nothing);
  assert.deepEqual(decide([6.4, 7, 6.4]), nothing);
  assert.deepEqual(decide([6.4, null, 6.4]), nothing);
});
test("a value exactly on the limit is still good", () => {
  assert.deepEqual(decide([6.5, 6.5, 6.5]), nothing);
  assert.deepEqual(decide([8.5, 8.5, 8.5]), nothing);
});
test("an active alarm is not started again", () => assert.deepEqual(decide([6.4, 6.4, 6.4], ["low"]), nothing));
test("an alarm ends only when the value is clearly back inside the limit", () => {
  assert.deepEqual(decide([6.55, 6.4, 6.4], ["low"]), nothing);
  assert.deepEqual(decide([6.6, 6.55, 6.4], ["low"]), { open: [], close: ["low"] });
  assert.deepEqual(decide([8.45, 8.6, 8.6], ["high"]), nothing);
  assert.deepEqual(decide([8.4, 8.45, 8.6], ["high"]), { open: [], close: ["high"] });
});
test("a broken sensor does not end a low alarm", () => {
  assert.deepEqual(decide([null, null, null], ["low"]), { open: ["sensor_fault"], close: [] });
  assert.deepEqual(decide([6.2, null, null], ["low", "sensor_fault"]), { open: [], close: ["sensor_fault"] });
});
test("a missing limit never starts an alarm and ends an old one", () => {
  const onlyHigh = { low: null, high: 1000, deadband: 20 };
  assert.deepEqual(decide([1, 1, 1], [], onlyHigh), nothing);
  assert.deepEqual(decide([1, 1, 1], ["low"], onlyHigh), { open: [], close: ["low"] });
});
