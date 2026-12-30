// Sends the energy meter's values to the broker: `pnpm run gateway`
import { readFileSync } from "node:fs";
import { idSchema } from "@aqua/contracts";
import { Gateway } from "./gateway.ts";

function required(name: string): string {
  const value = process.env[name];
  if (value) return value;
  console.error(`${name} is missing; run \`pnpm run setup\` first`);
  process.exit(1);
}

const deviceId = "meter-01";
const meter = { host: required("MODBUS_HOST"), port: Number(required("MODBUS_PORT")), unit: Number(required("MODBUS_UNIT")) };
const gateway = new Gateway({
  url: required("MQTT_URL"),
  site: idSchema.parse(required("SITE")),
  deviceId,
  password: required("MQTT_DEVICE_METER_01_PASSWORD"),
  ca: readFileSync(required("MQTT_CA_FILE")),
  meter,
  intervalMs: 5000,
  log: (message) => console.log(`${new Date().toLocaleTimeString("en-GB")}  ${message}`),
  onRefused: () => process.exit(1),
});
gateway.start();
console.log(`Gateway for ${deviceId}: Modbus TCP ${meter.host}:${meter.port} to MQTT, every 5 s. Press Ctrl+C to stop.`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    void gateway.stop().then(() => process.exit(0));
  });
}
