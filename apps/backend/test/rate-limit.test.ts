import assert from "node:assert/strict";
import { test } from "node:test";
import { BurstLimiter, WindowLimiter } from "../src/rate-limit.ts";

test("a burst is allowed, then only the average rate", () => {
  let now = 0;
  const limiter = new BurstLimiter(10, 2, () => now);
  const allowed = (tries: number) => Array.from({ length: tries }, () => limiter.take("a")).filter(Boolean).length;
  assert.equal(allowed(50), 10);
  now += 1000;
  assert.equal(allowed(50), 2);
  now += 3_600_000;
  assert.equal(allowed(50), 10, "a long pause never saves up more than one burst");
  assert.equal(limiter.take("b"), true, "one device does not use up another device's limit");
});

test("the window limiter counts each key separately and can forget", () => {
  const limiter = new WindowLimiter(60_000);
  assert.deepEqual([1, 2, 3].map(() => limiter.allow("a", 2)), [true, true, false]);
  assert.equal(limiter.allow("b", 2), true);
  limiter.forget("a");
  assert.equal(limiter.allow("a", 2), true);
});
