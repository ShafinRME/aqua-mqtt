// Compiles the ESP32's portable C++ code and checks it, including that its messages
// match the format the backend accepts. Needs g++.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Channel, parseDeviceMessage, topicFor } from "@aqua/contracts";

const dir = mkdtempSync(join(tmpdir(), "aqua-fw-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const exe = join(dir, "harness.exe");
const core = "firmware/esp32/lib/aqua_core";
execFileSync("g++", ["-std=c++11", "-Wall", "-Wextra", "-Werror", "-static", `-I${core}`, "tests/firmware/harness.cpp", `${core}/aqua_core.cpp`, "-o", exe]);
const r = JSON.parse(execFileSync(exe, { encoding: "utf8" }));

const parse = (channel: Channel, message: unknown) =>
  parseDeviceMessage(topicFor("demo-site", "esp32-well-01", channel), Buffer.from(JSON.stringify(message)));

test("pH follows the calibration line", () => {
  assert.equal(r.phNeutral, 7);
  assert.equal(r.phAcid, 4);
});
test("an unplugged or shorted pH probe is a fault, not a reading", () => {
  assert.equal(r.phShorted, null);
  assert.equal(r.phUnplugged, null);
});
test("TDS uses the probe formula and corrects for temperature", () => {
  assert.equal(r.tdsZero, 0);
  assert.ok(Math.abs(r.tdsOneVolt - 367.475) < 0.01);
  assert.ok(r.tdsOneVoltWarm < r.tdsOneVolt);
  assert.equal(r.tdsNoTemp, r.tdsOneVolt);
  assert.equal(r.tdsTooHigh, null);
});
test("DS18B20 error values become faults", () => {
  assert.equal(r.tempGood, 25.5);
  assert.equal(r.tempUnplugged, null);
  assert.equal(r.tempNotReady, null);
});
test("the median ignores a spike", () => {
  assert.equal(r.median, 1650);
  assert.equal(r.medianEmpty, 0);
});
test("the backend accepts the firmware's messages", () => {
  const good = parse("telemetry", r.good);
  assert.ok(good.ok && good.channel === "telemetry");
  assert.deepEqual(good.data.metrics, { ph: 7.13, tdsPpm: 320, tempC: 25 });
  const failed = parse("telemetry", r.failedSensors);
  assert.ok(failed.ok && failed.channel === "telemetry");
  assert.deepEqual(failed.data.metrics, { ph: null, tdsPpm: null, tempC: null });
  const online = parse("status", r.online);
  assert.ok(online.ok && online.channel === "status" && online.data.state === "online");
  assert.deepEqual(online.data.outputs, { pump: true, led: false });
  assert.deepEqual(parse("ack", r.ackDone), { ok: true, site: "demo-site", channel: "ack", data: r.ackDone });
  assert.ok(parse("ack", r.ackRejected).ok);
  assert.ok(parse("status", r.lost).ok);
});
test("times are formatted correctly, including leap days and after 2038", () => {
  assert.equal(r.isoStart, new Date(0).toISOString());
  assert.equal(r.isoLeapDay, new Date(1709251199999).toISOString());
  assert.equal(r.isoNewYear, new Date(1798761600000).toISOString());
  assert.equal(r.isoAfter2038, new Date(2147483648000).toISOString());
  assert.equal(r.isoSmallBufferFits, false);
});
test("the offline queue keeps order and removes only confirmed readings", () => {
  const o = r.outbox;
  assert.equal(o.empty, -1);
  assert.equal(o.first, 0);
  assert.equal(o.waitsForConfirm, -1);
  assert.equal(o.retryAfterTimeout, 0);
  assert.equal(o.wrongIdIgnored, true);
  assert.equal(o.confirmed, true);
  assert.equal(o.second, 1);
  assert.equal(o.resendAfterReconnect, 1);
});
test("a full queue drops the oldest reading and ignores its late confirmation", () => {
  const o = r.outbox;
  assert.equal(o.lateConfirmIgnored, true);
  assert.equal(o.dropped, 1);
  assert.equal(o.sizeAfterDrop, 3);
  assert.deepEqual(o.order, [1, 2, 3]);
  assert.equal(o.emptyAgain, -1);
});
test("the queue timeout survives the 49-day timer wrap", () => {
  assert.equal(r.outbox.wrapWaits, -1);
  assert.equal(r.outbox.wrapRetries, 9);
});
test("only a correct command ID is copied into an answer", () => assert.deepEqual(r.commandIds, [1, 0, 0, 0, 0]));
test("the pump stops after 60 seconds without a connection", () => assert.deepEqual(r.pump, [0, 0, 1, 0, 0, 0, 1]));
test("a message that does not fit is reported", () => assert.equal(r.tinyBufferFits, false));
