import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDeviceMessage, topicFor } from "../src/index.ts";

const valid = {
  v: 1, deviceId: "sim-well-01", bootId: "0123456789abcdef", seq: 0, ts: "2026-12-28T04:00:00.000Z",
  metrics: { ph: 7.1, tdsPpm: 320, tempC: 25.4 },
};
const topic = "aquamqtt/v1/demo-site/sim-well-01/telemetry";
const parse = (data: unknown, t = topic) => parseDeviceMessage(t, Buffer.from(JSON.stringify(data)));
const withMetric = (metric: object) => ({ ...valid, metrics: { ...valid.metrics, ...metric } });

test("accepts a valid reading", () => {
  assert.deepEqual(parse(valid), { ok: true, site: "demo-site", channel: "telemetry", data: valid });
});
test("ignores fields added by newer firmware", () => {
  assert.deepEqual(parse({ ...withMetric({ turbidity: 3 }), admin: true }), parse(valid));
  const status = { v: 1, deviceId: "sim-well-01", state: "online", ts: valid.ts, firmware: "x" };
  const parseStatus = (extra: object) => parse({ ...status, ...extra }, topic.replace("telemetry", "status"));
  assert.deepEqual(parseStatus({}), { ok: true, site: "demo-site", channel: "status", data: status });
  assert.deepEqual(parseStatus({ bootReason: "new-reason" }), { ok: true, site: "demo-site", channel: "status", data: { ...status, bootReason: "other" } });
});
test("accepts null for a failed sensor", () => assert.equal(parse(withMetric({ ph: null })).ok, true));

for (const [name, data] of Object.entries({
  "impossible pH": withMetric({ ph: 15 }),
  "text instead of a number": withMetric({ ph: "7.1" }),
  "missing sensor": { ...valid, metrics: { ph: 7 } },
  "negative sequence": { ...valid, seq: -1 },
  "bad time": { ...valid, ts: "yesterday" },
  "another device's ID": { ...valid, deviceId: "sim-well-02" },
  "null body": null,
})) {
  test(`rejects ${name}`, () => assert.equal(parse(data).ok, false));
}

test("accepts an energy reading, but not a mix of half a well and half a meter", () => {
  const metrics = { voltageV: 229.1, currentA: 6.2, powerKw: 3.7, powerFactor: 0.86, energyKwh: 1250.5 };
  const energy = { ...valid, metrics };
  assert.deepEqual(parse(energy), { ok: true, site: "demo-site", channel: "telemetry", data: energy });
  assert.equal(parse({ ...valid, metrics: { ...metrics, voltageV: null } }).ok, true);
  assert.equal(parse({ ...valid, metrics: { ph: 7, tdsPpm: 320, voltageV: 230, powerKw: 3 } }).ok, false);
  assert.equal(parse({ ...valid, metrics: { ...metrics, powerFactor: 2 } }).ok, false);
});

test("rejects invalid JSON, invalid UTF-8 and an empty message", () => {
  for (const bytes of [Buffer.from("{oops"), Buffer.from([0xff, 0xfe]), Buffer.alloc(0)]) {
    assert.equal(parseDeviceMessage(topic, bytes).ok, false);
  }
});
test("rejects unexpected topics", () => {
  for (const t of ["other/v1/a/sim-well-01/telemetry", `${topic}/extra`, "aquamqtt/v1/a/sim-well-01/command", ""]) {
    assert.equal(parse(valid, t).ok, false);
  }
});
test("checks a device's answer to a command", () => {
  const ack = { v: 1, deviceId: "sim-well-01", id: "0123456789abcdef", result: "done" };
  const ackTopic = topic.replace("telemetry", "ack");
  assert.deepEqual(parse(ack, ackTopic), { ok: true, site: "demo-site", channel: "ack", data: ack });
  assert.equal(parse({ ...ack, id: "1" }, ackTopic).ok, false);
  assert.equal(parse({ ...ack, result: "maybe" }, ackTopic).ok, false);
  assert.equal(parse({ ...ack, deviceId: "sim-well-02" }, ackTopic).ok, false);
});
test("topicFor builds a topic and refuses wildcards", () => {
  assert.equal(topicFor("demo-site", "sim-well-01", "telemetry"), topic);
  assert.throws(() => topicFor("+", "sim-well-01", "telemetry"));
  assert.throws(() => topicFor("a/b", "sim-well-01", "telemetry"));
});
