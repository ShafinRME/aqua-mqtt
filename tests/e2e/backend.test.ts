// Device login -> real broker -> backend -> real database.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { after, before, test } from "node:test";
import { type Telemetry, topicFor } from "@aqua/contracts";
import mqtt, { type MqttClient } from "mqtt";
import pg from "pg";
import { type Api, createApi } from "../../apps/backend/src/api.ts";
import { hashPassword, login as signIn } from "../../apps/backend/src/auth.ts";
import { databaseConfig, required } from "../../apps/backend/src/config.ts";
import { createPool } from "../../apps/backend/src/db.ts";
import { SimulatedDevice } from "../../apps/simulator/src/device.ts";
import { seededRandom, WaterModel } from "../../apps/simulator/src/water.ts";
import { Ingestor, type IngestorOptions } from "../../apps/backend/src/ingestor.ts";

const url = required("MQTT_URL");
const ca = readFileSync(process.env.MQTT_CA_FILE!);
const deviceId = "test-device";
const bootId = "0123456789abcdef";
const sites: string[] = [];
const running = new Set<() => Promise<void>>(); // so a failed test does not keep the program open
const admin = new pg.Pool({ ...databaseConfig("aqua_migrator", "DB_MIGRATOR_PASSWORD"), max: 3 });
let device: MqttClient;
const testUser = `test-${randomBytes(4).toString("hex")}`;
const testOperator = `${testUser}-op`;
const testPassword = randomBytes(16).toString("hex");
let testCookie = "";
let operatorCookie = "";

before(async () => {
  await admin.query("INSERT INTO users (username, password_hash, role) VALUES ($1, $3, 'viewer'), ($2, $3, 'operator')", [
    testUser, testOperator, await hashPassword(testPassword),
  ]);
  operatorCookie = `aqua_session=${(await signIn(admin, testOperator, testPassword))!.token}`;
  testCookie = `aqua_session=${(await signIn(admin, testUser, testPassword))!.token}`;
  device = await mqtt.connectAsync(url, {
    username: deviceId, password: required("MQTT_DEVICE_TEST_DEVICE_PASSWORD"), ca, protocolVersion: 5,
  });
});
after(async () => {
  await Promise.all([...running].map((stop) => stop()));
  await Promise.all(sites.map(async (site) => {
    await device.publishAsync(topicFor(site, deviceId, "status"), "", { qos: 1, retain: true });
    // Connecting with "clean" deletes the saved session and its queue.
    const session = await mqtt.connectAsync(url, { ...login(site), clean: true, ca, protocolVersion: 5 });
    await session.endAsync();
    await admin.query("DELETE FROM commands WHERE site = $1", [site]);
    await admin.query("DELETE FROM alarms WHERE site = $1", [site]);
    await admin.query("DELETE FROM readings WHERE site = $1", [site]);
    await admin.query("DELETE FROM devices WHERE site = $1", [site]);
  }));
  await admin.query("DELETE FROM users WHERE username IN ($1, $2)", [testUser, testOperator]); // also deletes the sessions
  await Promise.all([device.endAsync(), admin.end()]);
});

const login = (site: string) => ({ clientId: `test-${site}`, username: "svc-backend", password: required("MQTT_BACKEND_PASSWORD") });

function setup(dbPort = Number(required("DB_PORT")), extra: Partial<IngestorOptions> = {}) {
  const site = `e2e-${randomBytes(4).toString("hex")}`;
  sites.push(site);
  const logs: string[] = [];
  const start = async () => {
    const db = createPool({ port: dbPort, max: 3 });
    const broker = {
      get connected() { return ingestor.connected; },
      publish: (topic: string, payload: string) => ingestor.publish(topic, payload),
    };
    const api: Api = createApi({ db, site, broker, log: (m) => logs.push(m), heartbeatMs: 200 });
    const ingestor = new Ingestor({
      url, ca, ...login(site), site, db, offlineAlarmMs: 500, log: (m) => logs.push(m), onEvent: (event) => api.sendLive(event), ...extra,
    });
    const connections = () => logs.filter((l) => l.startsWith("connected")).length;
    const already = connections();
    await ingestor.start();
    await until("the backend to connect", () => connections() > already);
    const get = async (path: string, host = "localhost") => {
      const response = await api.inject({ url: path, headers: { host, cookie: testCookie } });
      return { status: response.statusCode, body: response.json() };
    };
    const stop = async () => {
      running.delete(stop);
      await Promise.all([ingestor.stop(), api.close()]);
      await db.end();
    };
    running.add(stop);
    return { ingestor, api, get, stop };
  };
  const reading = (seq: number, extra: Partial<Telemetry> = {}): Telemetry => ({
    v: 1, deviceId, bootId, seq, ts: new Date().toISOString(), metrics: { ph: 7.12, tdsPpm: 320, tempC: null }, ...extra,
  });
  const send = (data: unknown, channel: "telemetry" | "status" = "telemetry") =>
    device.publishAsync(topicFor(site, deviceId, channel), JSON.stringify(data), { qos: 1, retain: channel === "status" });
  const seqs = async () =>
    (await admin.query("SELECT seq::int FROM readings WHERE site = $1 ORDER BY received_at, seq", [site])).rows.map((r) => r.seq);
  const savedDevice = async () => (await admin.query("SELECT * FROM devices WHERE site = $1", [site])).rows[0];
  return { site, logs, start, reading, send, seqs, savedDevice };
}

async function until(what: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("saves each reading once and refuses bad messages without stopping", async () => {
  const t = setup();
  const { ingestor, stop } = await t.start();
  const first = t.reading(0);
  await t.send(first);
  await t.send(first);
  await t.send({ ...first, metrics: { ...first.metrics, ph: 99 } });
  await t.send(t.reading(1, { ts: new Date(Date.now() + 3_600_000).toISOString() }));
  // PostgreSQL text cannot hold a zero byte, so this passes our checks but the database refuses it.
  await t.send({ v: 1, deviceId, state: "online", ts: first.ts, firmware: "bad\u0000name" }, "status");
  await t.send(t.reading(2, { bootId: "fedcba9876543210" }));
  await until("2 saved readings", () => ingestor.totals.saved === 2);
  await stop();
  assert.deepEqual(ingestor.totals, { saved: 2, duplicates: 1, rejected: 3 });
  assert.deepEqual(await t.seqs(), [0, 2]);
  const { rows } = await admin.query("SELECT ph, tds_ppm, temp_c, measured_at FROM readings WHERE site = $1 AND seq = 0", [t.site]);
  assert.deepEqual(rows, [{ ph: 7.12, tds_ppm: 320, temp_c: null, measured_at: new Date(first.ts) }]);
});

test("remembers device status, and a repeated status does not look like a change", async () => {
  const t = setup();
  const { stop } = await t.start();
  const online = { v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: "test-1", bootReason: "watchdog" };
  await t.send(online, "status");
  await until("online", async () => (await t.savedDevice())?.state === "online");
  const since = (await t.savedDevice()).state_since;
  await t.send({ ...online, firmware: "test-2" }, "status");
  await until("new firmware", async () => (await t.savedDevice()).firmware === "test-2");
  assert.deepEqual((await t.savedDevice()).state_since, since);
  await t.send({ v: 1, deviceId, state: "offline", reason: "connection_lost" }, "status");
  await until("offline", async () => (await t.savedDevice()).state === "offline");
  const saved = await t.savedDevice();
  assert.equal(saved.state_reason, "connection_lost");
  assert.equal(saved.boot_reason, "watchdog");
  assert.ok(saved.state_since > since);
  await stop();
});

test("readings sent while the backend is stopped are saved when it returns", async () => {
  const t = setup();
  const first = await t.start();
  await t.send(t.reading(0));
  await until("the first reading", () => first.ingestor.totals.saved === 1);
  await first.stop();
  for (let seq = 1; seq <= 50; seq++) await t.send(t.reading(seq));
  assert.deepEqual(await t.seqs(), [0]);
  const second = await t.start();
  await until("the waiting readings", () => second.ingestor.totals.saved === 50);
  await second.stop();
  assert.deepEqual(await t.seqs(), Array.from({ length: 51 }, (_, i) => i));
});

test("no reading is lost or doubled when the database goes away", { timeout: 60_000 }, async (context) => {
  // The backend reaches the database through this relay, so the test can cut the line.
  const sockets = new Set<net.Socket>();
  const relay = net.createServer((incoming) => {
    const outgoing = net.connect(Number(required("DB_PORT")), required("DB_HOST"));
    for (const [from, to] of [[incoming, outgoing], [outgoing, incoming]] as const) {
      sockets.add(from);
      from.on("error", () => {}).on("close", () => { sockets.delete(from); to.destroy(); });
      from.pipe(to);
    }
  });
  const cut = () => {
    const closed = new Promise((resolve) => relay.close(resolve));
    for (const socket of sockets) socket.destroy();
    return closed;
  };
  context.after(cut);
  const listen = (port: number) => new Promise<void>((resolve) => relay.listen(port, "127.0.0.1", resolve));
  await listen(0);
  const { port } = relay.address() as net.AddressInfo;

  const t = setup(port);
  const { ingestor, stop } = await t.start();
  for (let seq = 0; seq < 100; seq++) {
    await t.send(t.reading(seq));
    if (seq === 30) await cut();
  }
  await until("the backend to notice", () => t.logs.some((l) => l.startsWith("cannot save")));
  assert.ok((await t.seqs()).length < 100, "the outage must really stop saving");
  await listen(port);
  await until("all readings", async () => (await t.seqs()).length === 100);
  await stop();
  assert.deepEqual(await t.seqs(), Array.from({ length: 100 }, (_, i) => i));
  assert.equal(ingestor.totals.rejected, 0);
});

test("alarms start, record the worst value and end", async () => {
  const t = setup();
  const { ingestor, get, stop } = await t.start();
  const values = [6.4, 6.3, 6.2, 5.9, 6.55, null, null, null, 7];
  for (const [seq, ph] of values.entries()) await t.send(t.reading(seq, { metrics: { ph, tdsPpm: 320, tempC: 25 } }));
  await until("all readings", () => ingestor.totals.saved === values.length);
  const { body } = await get("/api/alarms?state=all");
  assert.deepEqual(
    body.alarms.map((a: any) => [a.source, a.type, a.triggerValue, a.worstValue, a.closedAt !== null]),
    [["ph", "sensor_fault", null, null, true], ["ph", "low", 6.2, 5.9, true]],
  );
  assert.deepEqual((await get("/api/alarms")).body, { alarms: [] });

  // A long connection loss is an alarm; a short one or a planned shutdown is not.
  const alarmCount = async () => (await get("/api/devices")).body.devices[0].activeAlarms;
  await t.send({ v: 1, deviceId, state: "offline", reason: "connection_lost" }, "status");
  await until("the offline alarm", async () => (await alarmCount()) === 1);
  await t.send({ v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: "x" }, "status");
  await until("the alarm to end", async () => (await alarmCount()) === 0);
  for (let i = 0; i < 3; i++) {
    await t.send({ v: 1, deviceId, state: "offline", reason: "connection_lost" }, "status");
    await t.send({ v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: `back-${i}` }, "status");
  }
  await until("the last status", async () => (await t.savedDevice()).firmware === "back-2");
  await t.send({ v: 1, deviceId, state: "offline", reason: "shutdown" }, "status");
  await until("offline", async () => (await t.savedDevice()).state === "offline");
  await new Promise((resolve) => setTimeout(resolve, 1200)); // longer than the alarm delay
  assert.equal(await alarmCount(), 0);
  const offlineAlarms = (await get("/api/alarms?state=all")).body.alarms.filter((a: any) => a.type === "offline");
  assert.equal(offlineAlarms.length, 1);
  await stop();
});

test("the API returns saved data and refuses bad requests", async () => {
  const t = setup();
  const { ingestor, get, stop } = await t.start();
  const start = Date.now() - 60_000;
  const at = (seq: number) => new Date(start + seq * 1000).toISOString();
  for (let seq = 0; seq < 5; seq++) await t.send(t.reading(seq, { ts: at(seq) }));
  await until("5 readings", () => ingestor.totals.saved === 5);

  const times = async (query: string) =>
    (await get(`/api/devices/${deviceId}/readings${query}`)).body.readings.map((r: any) => r.measuredAt);
  assert.deepEqual(await times(""), [0, 1, 2, 3, 4].map(at));
  assert.deepEqual(await times("?limit=2"), [3, 4].map(at));
  assert.deepEqual(await times(`?from=${at(1)}&to=${at(2)}`), [1, 2].map(at));
  const { devices } = (await get("/api/devices")).body;
  assert.equal(devices.length, 1);
  assert.equal(devices[0].latestReading.ph, 7.12);
  assert.equal(devices[0].silent, false);
  assert.equal((await get("/api/limits")).body.limits.length, 5);
  assert.deepEqual(await get("/api/health"), { status: 200, body: { database: true, broker: true } });

  for (const [path, status] of [
    [`/api/devices/${deviceId}/readings?limit=999999`, 400],
    [`/api/devices/${deviceId}/readings?from=yesterday`, 400],
    [`/api/devices/${deviceId}/readings?unknown=1`, 400],
    ["/api/devices/x'%20OR%201=1--/readings", 400],
    ["/api/devices/no-such-device/readings", 404],
    ["/api/nothing", 404],
  ] as const) assert.equal((await get(path)).status, status, path);
  assert.equal((await get("/api/devices", "evil.example")).status, 403);

  // A connected device that has sent nothing for a while is reported as silent.
  await t.send({ v: 1, deviceId, state: "online", ts: at(0), firmware: "x" }, "status");
  await until("online", async () => (await t.savedDevice()).state === "online");
  await admin.query("UPDATE devices SET last_seen_at = now() - interval '2 minutes' WHERE site = $1", [t.site]);
  assert.equal((await get("/api/devices")).body.devices[0].silent, true);
  await stop();
});

test("when the database is down, the API says so without showing details", async () => {
  const broken = createPool({ port: 1 });
  const api = createApi({ db: broken, site: "demo-site", broker: { connected: true, publish: async () => {} } });
  const headers = { host: "localhost", cookie: testCookie };
  const response = await api.inject({ url: "/api/devices", headers });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { error: "temporarily unavailable" });
  assert.equal((await api.inject({ url: "/api/health", headers })).statusCode, 503);
  await Promise.all([api.close(), broken.end()]);
});

test("live updates reach a browser, and stopping does not wait for it", { timeout: 30_000 }, async () => {
  const t = setup();
  const { api, stop } = await t.start();
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const response = await fetch(`${address}/api/live`, { headers: { cookie: testCookie } });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  let text = "";
  const finished = (async () => {
    for await (const chunk of response.body!) text += Buffer.from(chunk).toString();
  })();
  for (let seq = 0; seq < 3; seq++) await t.send(t.reading(seq, { metrics: { ph: 5, tdsPpm: 320, tempC: 25 } }));
  await until("the alarm event", () => text.includes("event: alarm"));
  const events = [...text.matchAll(/event: (\w+)\ndata: (.+)\n\n/g)].map((m) => [m[1], JSON.parse(m[2]!)]);
  assert.deepEqual(events.map(([type]) => type), ["reading", "reading", "reading", "alarm"]);
  assert.equal(events[3]![1].type, "low");
  await stop();
  await finished;
});

const origin = "http://localhost";
const post = (api: Api, url: string, body?: object, headers: Record<string, string> = {}) =>
  api.inject({ method: "POST", url, headers: { host: "localhost", origin, ...headers }, ...(body && { payload: body }) });

test("login gives a protected cookie, and logout ends the session", async () => {
  const t = setup();
  const { api, stop } = await t.start();
  const response = await post(api, "/api/login", { username: ` ${testUser.toUpperCase()} `, password: testPassword });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { username: testUser, role: "viewer" });
  const setCookie = String(response.headers["set-cookie"]);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";")[0]!;

  const { rows } = await admin.query("SELECT encode(token_hash, 'escape') AS hash FROM sessions");
  assert.ok(rows.every((r) => !r.hash.includes(cookie.split("=")[1]!)), "the token itself must not be stored");

  const session = () => api.inject({ url: "/api/session", headers: { host: "localhost", cookie } });
  assert.deepEqual((await session()).json(), { username: testUser, role: "viewer", site: t.site });
  assert.equal((await post(api, "/api/logout", undefined, { cookie })).statusCode, 204);
  assert.equal((await session()).statusCode, 401);
  await stop();
});

test("without a valid login, nothing is shown", async () => {
  const t = setup();
  const { api, stop } = await t.start();
  const paths = ["session", "devices", `devices/${deviceId}/readings`, `devices/${deviceId}/history`, `devices/${deviceId}/health`, `devices/${deviceId}/commands`, "alarms", "limits", "live"];
  for (const cookie of ["", "aqua_session=wrong", "aqua_session="]) {
    for (const path of paths) {
      const response = await api.inject({ url: `/api/${path}`, headers: { host: "localhost", cookie } });
      assert.equal(response.statusCode, 401, path);
      assert.deepEqual(response.json(), { error: "please log in" });
    }
  }
  const token = randomBytes(32).toString("base64url");
  await admin.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     SELECT sha256(convert_to($1, 'UTF8')), id, now() - interval '1 second' FROM users WHERE username = $2`,
    [token, testUser],
  );
  const expired = await api.inject({ url: "/api/devices", headers: { host: "localhost", cookie: `aqua_session=${token}` } });
  assert.equal(expired.statusCode, 401);
  await stop();
});

test("password guessing is stopped, and wrong names look the same as wrong passwords", async () => {
  const t = setup();
  const { api, stop } = await t.start();
  const wrongName = await post(api, "/api/login", { username: "nobody-here", password: "wrong" });
  const guesses = await Promise.all(
    Array.from({ length: 6 }, () => post(api, "/api/login", { username: testUser, password: "wrong" })),
  );
  assert.deepEqual(guesses.map((g) => g.statusCode).sort(), [401, 401, 401, 401, 401, 429]);
  assert.equal(wrongName.statusCode, 401);
  assert.equal(guesses.find((g) => g.statusCode === 401)!.body, wrongName.body);
  // Now even the right password has to wait.
  assert.equal((await post(api, "/api/login", { username: testUser, password: testPassword })).statusCode, 429);
  await stop();
});

test("requests from other websites are refused", async () => {
  const t = setup();
  const { api, stop } = await t.start();
  const body = { username: testUser, password: testPassword };
  assert.equal((await post(api, "/api/login", body, { origin: "https://evil.example" })).statusCode, 403);
  assert.equal((await post(api, "/api/logout", undefined, { origin: "null", cookie: testCookie })).statusCode, 403);
  const noOrigin = await api.inject({ method: "POST", url: "/api/login", headers: { host: "localhost" }, payload: body });
  assert.equal(noOrigin.statusCode, 403);
  const asForm = await api.inject({
    method: "POST", url: "/api/login", headers: { host: "localhost", origin, "content-type": "text/plain" }, payload: JSON.stringify(body),
  });
  assert.equal(asForm.statusCode, 415);
  await stop();
});

test("live updates stop when the login ends", { timeout: 30_000 }, async () => {
  const t = setup();
  const { api, stop } = await t.start();
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const { rows } = await admin.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     SELECT sha256('short-lived'), id, now() + interval '1 second' FROM users WHERE username = $1 RETURNING user_id`,
    [testUser],
  );
  assert.equal(rows.length, 1);
  const response = await fetch(`${address}/api/live`, { headers: { cookie: "aqua_session=short-lived" } });
  assert.equal(response.status, 200);
  await response.text(); // returns only when the server ends the connection
  await stop();
});

test("history groups readings and keeps short peaks", async () => {
  const t = setup();
  const { ingestor, get, stop } = await t.start();
  const base = Math.floor((Date.now() - 300_000) / 10_000) * 10_000; // the start of a 10-second step
  const samples: [number, number | null][] = [[0, 7], [1000, 9], [2000, 7], [10_000, null], [20_000, 6]];
  for (const [seq, [offset, ph]] of samples.entries()) {
    await t.send(t.reading(seq, { ts: new Date(base + offset).toISOString(), metrics: { ph, tdsPpm: 300, tempC: 25 } }));
  }
  await until("the readings", () => ingestor.totals.saved === samples.length);
  const { body } = await get(`/api/devices/${deviceId}/history?minutes=15`);
  assert.equal(body.stepSeconds, 10);
  assert.deepEqual(body.points.map((p: any) => p.ph?.map((v: number) => Number(v.toFixed(2))) ?? null), [[7, 7.67, 9], null, [6, 6, 6]]);
  assert.equal((await get(`/api/devices/${deviceId}/history?minutes=7`)).status, 400);
  await stop();
});

test("a chart follows a device whose clock is slow", async () => {
  const t = setup();
  const { ingestor, get, stop } = await t.start();
  for (let seq = 0; seq < 3; seq++) {
    await t.send(t.reading(seq, { ts: new Date(Date.now() - 3_600_000 + seq * 1000).toISOString() }));
  }
  await until("the readings", () => ingestor.totals.saved === 3);
  const { body } = await get(`/api/devices/${deviceId}/history?minutes=15`);
  assert.ok(body.lateSeconds > 3590 && body.lateSeconds < 3620, String(body.lateSeconds));
  assert.ok(body.points.length > 0);
  await stop();
});

test("an operator can switch a real simulated device, and the record shows who did it", async () => {
  const t = setup();
  const { api, get, stop } = await t.start();
  const sim = new SimulatedDevice({
    url, ca, site: t.site, deviceId, password: required("MQTT_DEVICE_TEST_DEVICE_PASSWORD"), intervalMs: 500, water: new WaterModel(seededRandom(1)),
  });
  sim.start();
  await until("the device to be online", async () => (await t.savedDevice())?.state === "online");
  const path = `/api/devices/${deviceId}/commands`;
  const pump = async () => (await get("/api/devices")).body.devices[0].pumpOn;
  assert.equal(await pump(), false);

  const sent = await post(api, path, { target: "pump", on: true }, { cookie: operatorCookie });
  assert.equal(sent.statusCode, 202);
  await until("the pump to run", async () => (await pump()) === true);
  await until("the answer", async () => (await get(path)).body.commands[0].result === "done");
  const [record] = (await get(path)).body.commands;
  assert.deepEqual([record.target, record.on, record.sentBy], ["pump", true, testOperator]);
  assert.equal((await post(api, path, { target: "pump", on: false }, { cookie: operatorCookie })).statusCode, 202);
  await until("the pump to stop", async () => (await pump()) === false);

  assert.equal((await post(api, path, { target: "pump", on: true }, { cookie: testCookie })).statusCode, 403, "a viewer must not switch");
  assert.equal((await post(api, path, { target: "pump", on: true })).statusCode, 401);
  assert.equal((await post(api, path, { target: "heater", on: true }, { cookie: operatorCookie })).statusCode, 400);
  assert.equal((await post(api, path, { target: "pump", on: "yes" }, { cookie: operatorCookie })).statusCode, 400);

  await sim.stop();
  await until("offline", async () => (await t.savedDevice()).state === "offline");
  assert.equal((await post(api, path, { target: "pump", on: true }, { cookie: operatorCookie })).statusCode, 409);
  assert.equal((await get(path)).body.commands.length, 2, "refused commands are not recorded as sent");
  await stop();
});

test("a command is never delivered later to a device that was away", async () => {
  const t = setup();
  const { api, get, stop } = await t.start();
  const path = `/api/devices/${deviceId}/commands`;
  // The backend believes the device is online, but it is not listening.
  await t.send({ v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: "x" }, "status");
  await until("online", async () => (await t.savedDevice())?.state === "online");
  assert.equal((await post(api, path, { target: "pump", on: true }, { cookie: operatorCookie })).statusCode, 202);
  await new Promise((resolve) => setTimeout(resolve, 300));

  const received: string[] = [];
  const late = await mqtt.connectAsync(url, { username: deviceId, password: required("MQTT_DEVICE_TEST_DEVICE_PASSWORD"), ca, protocolVersion: 5 });
  late.on("message", (topic) => received.push(topic));
  await late.subscribeAsync(topicFor(t.site, deviceId, "command"));
  await new Promise((resolve) => setTimeout(resolve, 700));
  await late.endAsync();
  assert.deepEqual(received, []);
  assert.equal((await get(path)).body.commands[0].result, "waiting");
  await admin.query("UPDATE commands SET sent_at = now() - interval '1 minute' WHERE site = $1", [t.site]);
  assert.equal((await get(path)).body.commands[0].result, "no_answer");

  // An answer with an unknown ID changes nothing.
  await device.publishAsync(topicFor(t.site, deviceId, "ack"), JSON.stringify({ v: 1, deviceId, id: "ffffffffffffffff", result: "done" }), { qos: 1 });
  await t.send(t.reading(0));
  await until("a later message", async () => (await t.seqs()).length === 1);
  assert.equal((await get(path)).body.commands[0].result, "no_answer");
  await stop();
});

test("when the broker is not connected, a command fails at once and is recorded as not sent", async () => {
  const t = setup();
  const { ingestor, get, stop } = await t.start();
  await t.send({ v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: "x" }, "status");
  await until("online", async () => (await t.savedDevice())?.state === "online");
  const db = createPool({ max: 2 });
  const api = createApi({ db, site: t.site, broker: { connected: false, publish: async () => { throw new Error("down"); } } });
  const path = `/api/devices/${deviceId}/commands`;
  assert.equal((await post(api, path, { target: "led", on: true }, { cookie: operatorCookie })).statusCode, 503);
  assert.equal((await get(path)).body.commands[0].result, "not_sent");
  await Promise.all([api.close(), db.end(), stop()]);
  await assert.rejects(ingestor.publish("x", "y"));
});

test("an operator acknowledges an alarm, and it stays active until the problem ends", async () => {
  const t = setup();
  const { api, get, stop } = await t.start();
  for (let seq = 0; seq < 3; seq++) await t.send(t.reading(seq, { metrics: { ph: 5, tdsPpm: 320, tempC: 25 } }));
  await until("the alarm", async () => (await get("/api/alarms")).body.alarms.length === 1);
  const [{ id }] = (await get("/api/alarms")).body.alarms;
  const path = `/api/alarms/${id}/acknowledge`;
  assert.equal((await post(api, path, undefined, { cookie: testCookie })).statusCode, 403);
  assert.equal((await post(api, path, undefined, { cookie: operatorCookie })).statusCode, 200);
  const [alarm] = (await get("/api/alarms")).body.alarms;
  assert.equal(alarm.acknowledgedBy, testOperator);
  assert.equal(alarm.closedAt, null);
  assert.equal((await post(api, "/api/alarms/2147483647/acknowledge", undefined, { cookie: operatorCookie })).statusCode, 404);
  await stop();
});

test("device health counts missing readings and restarts", async () => {
  const t = setup();
  const { ingestor, get, stop } = await t.start();
  for (const seq of [0, 1, 4]) await t.send(t.reading(seq));
  await t.send(t.reading(0, { bootId: "fedcba9876543210" }));
  await until("the readings", () => ingestor.totals.saved === 4);
  const { body } = await get(`/api/devices/${deviceId}/health`);
  assert.deepEqual(body, { received: 4, missing: 2, starts: 2, connectionLosses: 0 });
  await stop();
});

test("a device that floods the backend is cut off, and the others are not", async () => {
  const t = setup(undefined, { deviceLimit: { burst: 5, perSecond: 0.001 } });
  const { ingestor, stop } = await t.start();
  for (let seq = 0; seq < 20; seq++) await t.send(t.reading(seq));
  await until("all messages", () => ingestor.totals.saved + ingestor.totals.rejected === 20);
  assert.deepEqual(ingestor.totals, { saved: 5, duplicates: 0, rejected: 15 });
  await stop();
});

test("a user cannot send commands without end", async () => {
  const t = setup();
  const { api, stop } = await t.start();
  await t.send({ v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: "x" }, "status");
  await until("online", async () => (await t.savedDevice())?.state === "online");
  const codes: number[] = [];
  for (let i = 0; i < 32; i++) {
    codes.push((await post(api, `/api/devices/${deviceId}/commands`, { target: "led", on: true }, { cookie: operatorCookie })).statusCode);
  }
  assert.deepEqual([codes.filter((c) => c === 202).length, codes.at(-1)], [30, 429]);
  await stop();
});
