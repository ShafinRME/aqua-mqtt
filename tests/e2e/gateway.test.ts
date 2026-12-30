// Simulated meter -> Modbus TCP -> gateway -> real broker -> backend -> real database -> API.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { after, test } from "node:test";
import { topicFor } from "@aqua/contracts";
import { encodeMeter, type MeterValues } from "@aqua/contracts/meter";
import mqtt from "mqtt";
import pg from "pg";
import { createApi } from "../../apps/backend/src/api.ts";
import { hashPassword, login } from "../../apps/backend/src/auth.ts";
import { databaseConfig, required } from "../../apps/backend/src/config.ts";
import { createPool } from "../../apps/backend/src/db.ts";
import { Ingestor } from "../../apps/backend/src/ingestor.ts";
import { Gateway } from "../../apps/gateway/src/gateway.ts";
import { createModbusServer } from "../../apps/meter/src/modbus-server.ts";

const url = required("MQTT_URL");
const ca = readFileSync(required("MQTT_CA_FILE"));
const deviceId = "test-device"; // stands in for the meter
const password = required("MQTT_DEVICE_TEST_DEVICE_PASSWORD");
const site = `e2e-${randomBytes(4).toString("hex")}`;
const username = `test-${randomBytes(4).toString("hex")}`;
const backendLogin = { clientId: `test-${site}`, username: "svc-backend", password: required("MQTT_BACKEND_PASSWORD") };
const admin = new pg.Pool({ ...databaseConfig("aqua_migrator", "DB_MIGRATOR_PASSWORD"), max: 2 });
const cleanup: (() => unknown)[] = [];

after(async () => {
  for (const step of cleanup.reverse()) await step();
  const device = await mqtt.connectAsync(url, { username: deviceId, password, ca, protocolVersion: 5 });
  await device.publishAsync(topicFor(site, deviceId, "status"), "", { qos: 1, retain: true });
  await device.endAsync();
  await (await mqtt.connectAsync(url, { ...backendLogin, clean: true, ca, protocolVersion: 5 })).endAsync();
  for (const table of ["alarms", "readings", "devices"]) await admin.query(`DELETE FROM ${table} WHERE site = $1`, [site]);
  await admin.query("DELETE FROM users WHERE username = $1", [username]);
  await admin.end();
});

async function until(what: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("meter readings reach the API; problems with the meter become alarms", { timeout: 90_000 }, async () => {
  const values: MeterValues = {
    voltageL1: 230, voltageL2: 231, voltageL3: 229, currentL1: 6, currentL2: 6.5, currentL3: 6,
    powerW: 3700, powerFactor: 0.86, energyKwh: 1250,
  };
  // A meter that can be switched off, or be connected but silent.
  let silent = false;
  const sockets = new Set<net.Socket>();
  const createMeter = () => {
    const server = createModbusServer(1, () => encodeMeter(values));
    server.prependListener("connection", (socket) => {
      sockets.add(socket);
      if (silent) socket.write = () => true;
    });
    return server;
  };
  const switchOff = (server: net.Server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  });
  let meter = createMeter();
  await new Promise<void>((resolve) => meter.listen(0, "127.0.0.1", resolve));
  const { port } = meter.address() as net.AddressInfo;
  cleanup.push(() => switchOff(meter));
  const switchOn = () => {
    meter = createMeter();
    return new Promise<void>((resolve) => meter.listen(port, "127.0.0.1", resolve));
  };

  const db = createPool({ max: 3 });
  const ingestor = new Ingestor({ url, ca, ...backendLogin, site, db, offlineAlarmMs: 500 });
  const api = createApi({ db, site, broker: ingestor });
  cleanup.push(async () => { await Promise.all([ingestor.stop(), api.close()]); await db.end(); });
  await ingestor.start();
  await until("the backend", () => ingestor.connected);

  await admin.query("INSERT INTO users (username, password_hash, role) VALUES ($1, $2, 'operator')", [username, await hashPassword("test password")]);
  const cookie = `aqua_session=${(await login(admin, username, "test password"))!.token}`;
  const headers = { host: "localhost", origin: "http://localhost", cookie };
  const get = async (path: string) => (await api.inject({ url: `/api/${path}`, headers })).json();
  const device = async () => (await get("devices")).devices[0];
  const activeAlarms = async () => (await get("alarms")).alarms.map((a: any) => `${a.source} ${a.type}`);

  const logs: string[] = [];
  const gateway = new Gateway({ url, ca, site, deviceId, password, meter: { host: "127.0.0.1", port, unit: 1 }, intervalMs: 100, log: (m) => logs.push(m) });
  cleanup.push(() => gateway.stop());
  gateway.start();

  await until("3 readings", () => ingestor.totals.saved >= 3);
  const first = await device();
  assert.equal(first.kind, "energy");
  assert.equal(first.state, "online");
  assert.equal(first.pumpOn, null);
  const { voltageV, currentA, powerKw, powerFactor, energyKwh, ph } = first.latestReading;
  assert.deepEqual({ voltageV, currentA, powerKw, powerFactor, energyKwh, ph }, { voltageV: 229, currentA: 6.5, powerKw: 3.7, powerFactor: 0.86, energyKwh: 1250, ph: null });
  assert.deepEqual(await activeAlarms(), [], "missing water values must not look like broken sensors");

  // The counter goes up by 2, is set back to 0, then goes up by 1.
  for (const counter of [1252, 0, 1]) {
    values.energyKwh = counter;
    await until(`the counter at ${counter}`, async () => (await device()).latestReading.energyKwh === counter);
  }
  assert.equal((await get(`devices/${deviceId}/health`)).energyUsedKwh, 3);
  const { points } = await get(`devices/${deviceId}/history?minutes=15`);
  assert.deepEqual(points.at(-1).powerKw.map((v: number) => Number(v.toFixed(3))), [3.7, 3.7, 3.7]);
  assert.equal("ph" in points.at(-1), false);
  assert.equal((await get(`devices/${deviceId}/readings?limit=1`)).readings[0].powerKw, 3.7);

  const command = await api.inject({ method: "POST", url: `/api/devices/${deviceId}/commands`, headers, payload: { target: "pump", on: true } });
  assert.equal(command.statusCode, 409, "a meter cannot be switched");

  values.voltageL3 = 4; // one dead phase
  values.powerW = 6200;
  await until("both alarms", async () => (await activeAlarms()).length === 2);
  assert.deepEqual((await activeAlarms()).sort(), ["powerKw high", "voltageV low"]);
  Object.assign(values, { voltageL3: 229, powerW: 3700 });
  await until("the alarms to end", async () => (await activeAlarms()).length === 0);

  // The gateway still works, so it reports the lost meter itself.
  await switchOff(meter);
  await until("the offline alarm", async () => (await activeAlarms()).includes("connection offline"));
  await switchOn();
  await until("the meter to be back", async () => (await device()).state === "online");
  assert.deepEqual(await activeAlarms(), []);

  // Connected but not answering: the gateway must not wait forever.
  await switchOff(meter);
  silent = true;
  await switchOn();
  await until("offline", async () => (await device()).state === "offline");
  await switchOff(meter);
  silent = false;
  await switchOn();
  const before = ingestor.totals.saved;
  await until("new readings", () => ingestor.totals.saved > before + 3);

  assert.equal(ingestor.totals.rejected, 0);
  const { missing } = await get(`devices/${deviceId}/health`);
  assert.equal(missing, 0);
  assert.equal(logs.filter((l) => l.includes("no answer from the meter")).length, 2, logs.join("\n"));
  await gateway.stop();
  await until("a planned stop", async () => (await device()).stateReason === "shutdown");
});
