// Breaks parts of the running system on purpose and checks that no reading is lost
// or saved twice: `pnpm run test:failure`
//
// Everything runs in its own Docker project with its own ports and data, so the
// normal system on this computer is not touched.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { databaseConfig, required } from "../../apps/backend/src/config.ts";
import { SimulatedDevice } from "../../apps/simulator/src/device.ts";
import { seededRandom, WaterModel } from "../../apps/simulator/src/water.ts";

const PROJECT = "aqua-mqtt-failure";
const SITE = "failure-test";
const API_PORT = "18090";
Object.assign(process.env, { MQTT_PORT: "18883", MQTT_URL: "mqtts://127.0.0.1:18883", DB_PORT: "15433", SITE, API_PORT });

const compose = (...args: string[]) => execFileSync("docker", ["compose", "-p", PROJECT, ...args], { stdio: ["ignore", "ignore", "pipe"] });
const ca = readFileSync(required("MQTT_CA_FILE"));
let backend: ChildProcess;

function startBackend(): void {
  backend = spawn(process.execPath, ["--import", "tsx", "apps/backend/src/main.ts"], { stdio: ["ignore", "ignore", "inherit"] });
}
async function until(what: string, seconds: number, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
const healthy = () => until("the backend to be healthy", 60, async () => (await fetch(`http://localhost:${API_PORT}/api/health`)).ok);

/** One new connection each time, because these tests also break the database. */
async function query<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  const client = new pg.Client(databaseConfig("aqua_migrator", "DB_MIGRATOR_PASSWORD"));
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<T>(sql, values)).rows;
  } finally {
    await client.end();
  }
}

before(async () => {
  compose("down", "-v", "--timeout", "2"); // left over from a run that was stopped
  compose("up", "-d", "--wait");
  execFileSync(process.execPath, ["--import", "tsx", "apps/backend/src/migrate.ts"], { stdio: "ignore" });
  startBackend();
  await healthy();
});
after(() => {
  backend?.kill("SIGKILL");
  compose("down", "-v", "--timeout", "2");
});

/** Sends readings all the time while `breakSomething` runs, then compares sent and saved. */
async function measureLoss(breakSomething: () => Promise<void>): Promise<{ sent: number; saved: number }> {
  await healthy();
  const known = (await query<{ boot_id: string }>("SELECT DISTINCT boot_id FROM readings")).map((r) => r.boot_id);
  class CountingWater extends WaterModel {
    sent = 0;
    override next() {
      this.sent++;
      return super.next();
    }
  }
  const water = new CountingWater(seededRandom(1));
  const device = new SimulatedDevice({
    url: required("MQTT_URL"), ca, site: SITE, deviceId: "test-device", password: required("MQTT_DEVICE_TEST_DEVICE_PASSWORD"), intervalMs: 100, water,
  });
  device.start();
  const result = () =>
    query<{ saved: number; different: number }>(
      "SELECT count(*)::int AS saved, count(DISTINCT seq)::int AS different FROM readings WHERE NOT boot_id = ANY($1)",
      [known],
    ).then((rows) => rows[0]!);
  try {
    await until("the first readings", 20, async () => (await result()).saved > 10);
    await breakSomething();
    const sentBefore = water.sent;
    await healthy();
    // New readings after the repair prove that the whole path works again.
    await until("new readings", 60, async () => (await query("SELECT FROM readings WHERE NOT boot_id = ANY($1) AND seq > $2", [known, sentBefore])).length > 5);
  } finally {
    await device.stop();
  }
  // Give the last waiting readings time to arrive, then stop as soon as nothing changes.
  let last = -1;
  await until("the last readings", 60, async () => {
    const { saved } = await result();
    const settled = saved === water.sent || saved === last;
    last = saved;
    if (!settled) await sleep(2000);
    return settled;
  });
  const { saved, different } = await result();
  assert.equal(saved, different, "a reading was saved twice");
  return { sent: water.sent, saved };
}

test("the backend crashes: nothing is lost", async () => {
  const { sent, saved } = await measureLoss(async () => {
    backend.kill("SIGKILL");
    await sleep(3000);
    startBackend();
  });
  assert.equal(saved, sent);
});

test("the database crashes: nothing is lost", async () => {
  const { sent, saved } = await measureLoss(async () => {
    compose("kill", "-s", "SIGKILL", "postgres");
    await sleep(3000);
    compose("up", "-d", "--wait", "postgres");
  });
  assert.equal(saved, sent);
});

test("the database freezes without closing connections: nothing is lost", async () => {
  const { sent, saved } = await measureLoss(async () => {
    compose("pause", "postgres");
    await sleep(18_000); // longer than the backend waits for an answer
    compose("unpause", "postgres");
  });
  assert.equal(saved, sent);
});

test("the broker restarts normally: nothing is lost", async () => {
  const { sent, saved } = await measureLoss(async () => {
    compose("stop", "mosquitto");
    await sleep(3000);
    compose("up", "-d", "--wait", "mosquitto");
  });
  assert.equal(saved, sent);
});

test("the broker crashes: only messages it was passing on at that moment can be lost", async (context) => {
  const { sent, saved } = await measureLoss(async () => {
    compose("kill", "-s", "SIGKILL", "mosquitto");
    await sleep(3000);
    compose("up", "-d", "--wait", "mosquitto");
  });
  context.diagnostic(`lost ${sent - saved} of ${sent}`);
  assert.ok(sent - saved <= 20, `lost ${sent - saved}`); // 20 = max_inflight_messages
});
