import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { idSchema } from "@aqua/contracts";
import { SimulatedDevice } from "./device.ts";
import { FAULTS, type Fault, seededRandom, WaterModel } from "./water.ts";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const { values } = parseArgs({
  options: {
    site: { type: "string", default: "demo-site" },
    devices: { type: "string", default: "sim-well-01,sim-well-02" },
    interval: { type: "string", default: "5000" },
    fault: { type: "string", default: "none" }, // applies to the last device in the list
  },
});

const intervalMs = Number(values.interval);
if (!Number.isInteger(intervalMs) || intervalMs < 100) fail("--interval must be a whole number of at least 100 (milliseconds)");
if (!FAULTS.includes(values.fault as Fault)) fail(`--fault must be one of: ${FAULTS.join(", ")}`);
if (!idSchema.safeParse(values.site).success) fail("--site may use only lowercase letters, digits and hyphens");
const url = process.env.MQTT_URL || fail("MQTT_URL is missing; run `pnpm run setup` first");

const ca = readFileSync(process.env.MQTT_CA_FILE || fail("MQTT_CA_FILE is missing; run `pnpm run setup` first"));

const deviceIds = values.devices.split(",");
const devices = deviceIds.map((deviceId, index) => {
  if (!idSchema.safeParse(deviceId).success) fail(`Invalid device ID: ${deviceId}`);
  const name = `MQTT_DEVICE_${deviceId.toUpperCase().replaceAll("-", "_")}_PASSWORD`;
  const password = process.env[name] || fail(`${name} is missing in .env`);
  const fault = index === deviceIds.length - 1 ? (values.fault as Fault) : "none";
  const water = new WaterModel(seededRandom(Date.now() + index), fault);
  return new SimulatedDevice({
    url, site: values.site, deviceId, password, ca, intervalMs, water, log: console.log, onRefused: () => process.exit(1),
  });
});

for (const device of devices) device.start();
console.log(`${devices.length} simulated device(s) sending every ${intervalMs / 1000} s. Press Ctrl+C to stop.`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void Promise.all(devices.map((d) => d.stop())).then(() => process.exit(0));
  });
}
