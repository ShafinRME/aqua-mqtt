import assert from "node:assert/strict";
import { test } from "node:test";
import { toMetrics } from "../src/metrics.ts";

const normal = {
  voltageL1: 229.96, voltageL2: 231, voltageL3: 230.5, currentL1: 6.1, currentL2: 6.234, currentL3: 6,
  powerW: 3700.4, powerFactor: 0.861, energyKwh: 1250.126,
};

test("reports the lowest voltage and the highest current", () => {
  assert.deepEqual(toMetrics(normal), { voltageV: 230, currentA: 6.23, powerKw: 3.7, powerFactor: 0.86, energyKwh: 1250.13 });
  assert.equal(toMetrics({ ...normal, voltageL2: 3 }).voltageV, 3);
});
test("a value that cannot be true becomes null and does not spoil the others", () => {
  const bad = toMetrics({ ...normal, voltageL1: NaN, currentL3: Infinity, powerFactor: 7, energyKwh: -1 });
  assert.deepEqual(bad, { voltageV: null, currentA: null, powerKw: 3.7, powerFactor: null, energyKwh: null });
});
