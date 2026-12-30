// Checks the broker's security rules against the running container.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { after, test } from "node:test";
import mqtt from "mqtt";

const { MQTT_URL, MQTT_BACKEND_PASSWORD, MQTT_CA_FILE, MQTT_DEVICE_SIM_WELL_01_PASSWORD, MQTT_DEVICE_TEST_DEVICE_PASSWORD } = process.env;
const ca = readFileSync(MQTT_CA_FILE);
const BASE = "aquamqtt/v1/test-site";
const clients = [];
after(() => Promise.all(clients.map((c) => c.endAsync(true))));

async function connect(username, password, options = {}) {
  const client = await mqtt.connectAsync(
    MQTT_URL,
    { username, password, protocolVersion: 5, reconnectPeriod: 0, connectTimeout: 5000, clientId: `test-${randomUUID()}`, ca, ...options },
    false,
  );
  client.on("error", () => {});
  clients.push(client);
  return client;
}
const backend = () => connect("svc-backend", MQTT_BACKEND_PASSWORD);
const device = () => connect("test-device", MQTT_DEVICE_TEST_DEVICE_PASSWORD);

const nextMessage = (client) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no message within 5 s")), 5000);
    client.once("message", (topic, payload) => {
      clearTimeout(timer);
      resolve({ topic, payload: payload.toString() });
    });
  });

const NOT_AUTHORIZED = 0x87;
const denied = (error) => error.code === NOT_AUTHORIZED || /not authorized/i.test(error.message);

test("a client without a password is refused", async () => {
  await assert.rejects(connect(undefined, undefined), denied);
});

test("a wrong password is refused", async () => {
  await assert.rejects(connect("test-device", "wrong-password"), denied);
});

test("a device's reading reaches the backend", async () => {
  const [b, d] = await Promise.all([backend(), device()]);
  await b.subscribeAsync(`${BASE}/+/telemetry`, { qos: 1 });
  const received = nextMessage(b);
  const payload = JSON.stringify({ test: randomUUID() });
  await d.publishAsync(`${BASE}/test-device/telemetry`, payload, { qos: 1 });
  assert.deepEqual(await received, { topic: `${BASE}/test-device/telemetry`, payload });
});

test("a backend command reaches the right device", async () => {
  const [b, d] = await Promise.all([backend(), device()]);
  await d.subscribeAsync(`${BASE}/test-device/command`, { qos: 1 });
  const received = nextMessage(d);
  await b.publishAsync(`${BASE}/test-device/command`, "led-on", { qos: 1 });
  assert.equal((await received).payload, "led-on");
});

test("a device cannot publish as another device", async () => {
  const d = await device();
  await assert.rejects(d.publishAsync(`${BASE}/sim-well-02/telemetry`, "fake", { qos: 1 }), denied);
});

test("a device cannot send commands", async () => {
  const d = await device();
  await assert.rejects(d.publishAsync(`${BASE}/test-device/command`, "x", { qos: 1 }), denied);
});

test("the backend cannot fake a reading", async () => {
  const b = await backend();
  await assert.rejects(b.publishAsync(`${BASE}/test-device/telemetry`, "fake", { qos: 1 }), denied);
});

test("a device cannot read another device's data", async () => {
  const [b, d] = await Promise.all([backend(), device()]);
  const seen = [];
  d.on("message", (topic) => seen.push(topic));
  // Mosquitto may accept a wide subscription but must filter what it delivers.
  await d.subscribeAsync(["#", `${BASE}/+/command`], { qos: 1 }).catch(() => {});
  await b.publishAsync(`${BASE}/sim-well-02/command`, "secret", { qos: 1 });
  // This later, allowed message proves delivery works and that the first was filtered.
  await b.publishAsync(`${BASE}/test-device/command`, "allowed", { qos: 1 });
  const deadline = Date.now() + 5000;
  while (!seen.includes(`${BASE}/test-device/command`) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(seen.includes(`${BASE}/test-device/command`), "allowed message was not delivered");
  assert.ok(!seen.includes(`${BASE}/sim-well-02/command`), "another device's message leaked");
});

test("a real device is limited to its own site", async () => {
  const d = await connect("sim-well-01", MQTT_DEVICE_SIM_WELL_01_PASSWORD);
  await assert.rejects(d.publishAsync("aquamqtt/v1/other-site/sim-well-01/telemetry", "x", { qos: 1 }), denied);
});

test("a client refuses a broker that our CA did not sign", async () => {
  // Without our CA, the certificate looks like one from an attacker.
  await assert.rejects(connect("test-device", MQTT_DEVICE_TEST_DEVICE_PASSWORD, { ca: undefined }), /certificate/i);
});

test("a client refuses a certificate made for another address", async () => {
  const { hostname, port } = new URL(MQTT_URL);
  const check = connect("test-device", MQTT_DEVICE_TEST_DEVICE_PASSWORD, { host: hostname, port, servername: "evil.example" });
  await assert.rejects(check, /altnames|certificate/i);
});

test("old, weak TLS versions are refused", async () => {
  const old = { minVersion: "TLSv1", maxVersion: "TLSv1.1", ciphers: "DEFAULT@SECLEVEL=0" };
  await assert.rejects(connect("test-device", MQTT_DEVICE_TEST_DEVICE_PASSWORD, old));
});

test("the broker does not answer without encryption", async () => {
  const { hostname, port } = new URL(MQTT_URL);
  // A normal unencrypted MQTT login message
  const plainConnect = Buffer.from([0x10, 0x0f, 0, 4, ...Buffer.from("MQTT"), 4, 2, 0, 60, 0, 3, ...Buffer.from("abc")]);
  const answer = await new Promise((resolve) => {
    const received = [];
    const socket = net.connect(Number(port), hostname, () => socket.write(plainConnect));
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("error", () => {});
    socket.on("close", () => resolve(Buffer.concat(received)));
  });
  assert.notEqual(answer[0], 0x20, "0x20 would be an MQTT login answer");
});

test("a message that is too large is not delivered", async () => {
  const [b, d] = await Promise.all([backend(), device()]);
  const seen = [];
  b.on("message", (_topic, payload) => seen.push(payload.length));
  await b.subscribeAsync(`${BASE}/test-device/telemetry`, { qos: 1 });
  d.publishAsync(`${BASE}/test-device/telemetry`, "x".repeat(5000), { qos: 1 }).catch(() => {});
  const other = await device();
  await other.publishAsync(`${BASE}/test-device/telemetry`, "small", { qos: 1 });
  const deadline = Date.now() + 5000;
  while (seen.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, [5]);
});
