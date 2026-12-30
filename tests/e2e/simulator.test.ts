// Simulated device -> real broker -> backend login.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { type DeviceMessage, parseDeviceMessage, topicFor } from "@aqua/contracts";
import mqtt from "mqtt";
import { SimulatedDevice } from "../../apps/simulator/src/device.ts";
import { seededRandom, WaterModel } from "../../apps/simulator/src/water.ts";

const url = process.env.MQTT_URL!;
const ca = readFileSync(process.env.MQTT_CA_FILE!);
const password = process.env.MQTT_DEVICE_TEST_DEVICE_PASSWORD!;
const deviceId = "test-device";
const sites: string[] = [];
// A new site name per test keeps it apart from a simulator that is already running.
const newSite = () => {
  const site = `e2e-${randomBytes(4).toString("hex")}`;
  sites.push(site);
  return site;
};

after(async () => {
  // An empty retained message removes the test's saved status from the broker.
  const c = await mqtt.connectAsync(url, { username: deviceId, password, ca, protocolVersion: 5 });
  await Promise.all(sites.map((s) => c.publishAsync(topicFor(s, deviceId, "status"), "", { qos: 1, retain: true })));
  await c.endAsync();
});

async function listen(site: string) {
  const client = await mqtt.connectAsync(url, {
    username: "svc-backend", password: process.env.MQTT_BACKEND_PASSWORD, ca, protocolVersion: 5,
  });
  const messages: (DeviceMessage & { retained: boolean })[] = [];
  client.on("message", (topic, payload, packet) => messages.push({ ...parseDeviceMessage(topic, payload), retained: packet.retain }));
  await client.subscribeAsync([topicFor(site, deviceId, "telemetry"), topicFor(site, deviceId, "status")], { qos: 1 });
  const until = async (what: string, check: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const readings = () => messages.flatMap((m) => (m.ok && m.channel === "telemetry" ? [m.data] : []));
  const statuses = () => messages.flatMap((m) => (m.ok && m.channel === "status" ? [{ ...m.data, retained: m.retained }] : []));
  return { client, messages, readings, statuses, until };
}

test("readings arrive valid and in order, and a normal stop reports shutdown", async () => {
  const site = newSite();
  const backend = await listen(site);
  const device = new SimulatedDevice({ url, ca, site, deviceId, password, intervalMs: 100, water: new WaterModel(seededRandom(1)) });
  device.start();
  await backend.until("5 readings", () => backend.readings().length >= 5);
  await device.stop();
  await backend.until("offline status", () => backend.statuses().at(-1)?.state === "offline");
  assert.ok(backend.messages.every((m) => m.ok), "every message must be valid");
  assert.deepEqual(backend.readings().map((r) => r.seq), backend.readings().map((_, i) => i));
  assert.equal(new Set(backend.readings().map((r) => r.bootId)).size, 1);
  assert.deepEqual(backend.statuses().map((s) => s.state), ["online", "offline"]);
  const last = backend.statuses().at(-1)!;
  assert.equal(last.state === "offline" && last.reason, "shutdown");
  await backend.client.endAsync();
});

test("if a device crashes, the broker reports it offline, also to late subscribers", async () => {
  const site = newSite();
  const backend = await listen(site);
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/simulator/src/main.ts", "--site", site, "--devices", deviceId, "--interval", "200"],
    { stdio: "ignore" },
  );
  try {
    await backend.until("a reading", () => backend.readings().length > 0);
  } finally {
    child.kill("SIGKILL");
  }
  await backend.until("offline status", () => backend.statuses().at(-1)?.state === "offline");
  const late = await listen(site);
  await late.until("retained status", () => late.statuses().length > 0);
  assert.deepEqual(late.statuses()[0], { v: 1, deviceId, state: "offline", reason: "connection_lost", retained: true });
  await Promise.all([backend.client.endAsync(), late.client.endAsync()]);
});

test("a wrong password stops the device instead of retrying forever", async () => {
  const refused = Promise.withResolvers<void>();
  const device = new SimulatedDevice({
    url, ca, site: newSite(), deviceId, password: "wrong", intervalMs: 1000,
    water: new WaterModel(seededRandom(1)), onRefused: refused.resolve,
  });
  device.start();
  const timer = setTimeout(() => refused.reject(new Error("the device was not told it was refused")), 5000);
  await refused.promise;
  clearTimeout(timer);
});

test("two simulators with the same device do not fight: one of them stops", async () => {
  const site = newSite();
  const backend = await listen(site);
  const stopped: SimulatedDevice[] = [];
  const create = () => {
    const device: SimulatedDevice = new SimulatedDevice({
      url, ca, site, deviceId, password, intervalMs: 100, water: new WaterModel(seededRandom(1)), onRefused: () => stopped.push(device),
    });
    return device;
  };
  const both = [create(), create()];
  both[0]!.start();
  await backend.until("the first device", () => backend.readings().length > 0);
  both[1]!.start();
  // Usually the first one stops. If it was sending at that very moment, it can miss the
  // broker's message; then it reconnects, and the second one stops.
  await backend.until("one device to stop", () => stopped.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 3000)); // longer than the reconnect delay
  assert.equal(stopped.length, 1);
  const before = backend.readings().length;
  await backend.until("readings from the other device", () => backend.readings().length > before + 5);
  assert.equal(new Set(backend.readings().slice(-5).map((r) => r.bootId)).size, 1);
  await both.find((d) => d !== stopped[0])!.stop();
  await backend.client.endAsync();
});
