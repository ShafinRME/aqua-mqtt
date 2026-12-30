import assert from "node:assert/strict";
import { test } from "node:test";
import { telemetrySchema } from "@aqua/contracts";
import { type Fault, seededRandom, WaterModel } from "../src/water.ts";

const run = (fault: Fault, count = 2000, seed = 1) => {
  const model = new WaterModel(seededRandom(seed), fault);
  return Array.from({ length: count }, () => model.next());
};

test("the same seed gives the same readings", () => {
  assert.deepEqual(run("none", 50, 7), run("none", 50, 7));
  assert.notDeepEqual(run("none", 50, 7), run("none", 50, 8));
});
test("normal water stays in a safe range and always fits the message format", () => {
  for (const m of run("none")) {
    assert.ok(telemetrySchema.shape.metrics.safeParse(m).success);
    assert.ok(m.ph! > 6.5 && m.ph! < 8.5, `pH ${m.ph}`);
  }
});
test("the acid fault pulls pH below 6.5 within a minute (12 readings)", () => {
  assert.ok(run("acid", 12).at(-1)!.ph! < 6.5);
});
test("a failed pH sensor reports null, and other sensors still work", () => {
  const m = run("ph-sensor", 1)[0]!;
  assert.equal(m.ph, null);
  assert.equal(typeof m.tdsPpm, "number");
});
