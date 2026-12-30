// Shows device messages live in the terminal: `pnpm run watch`
import { readFileSync } from "node:fs";
import { parseDeviceMessage, TOPIC_ROOT } from "@aqua/contracts";
import mqtt from "mqtt";

const { MQTT_URL, MQTT_BACKEND_PASSWORD, MQTT_CA_FILE } = process.env;
if (!MQTT_URL || !MQTT_BACKEND_PASSWORD || !MQTT_CA_FILE) {
  console.error("Settings are missing; run `pnpm run setup` first");
  process.exit(1);
}

const ca = readFileSync(MQTT_CA_FILE);
const client = mqtt.connect(MQTT_URL, { username: "svc-backend", password: MQTT_BACKEND_PASSWORD, ca, protocolVersion: 5 });
const show = (value: number | null, unit = "") => (value === null ? "SENSOR FAULT" : `${value}${unit}`);
const time = () => new Date().toLocaleTimeString("en-GB");

client.on("connect", () => {
  console.log("Connected. Waiting for readings. Press Ctrl+C to stop.\n");
  client.subscribe([`${TOPIC_ROOT}/+/+/telemetry`, `${TOPIC_ROOT}/+/+/status`, `${TOPIC_ROOT}/+/+/ack`], { qos: 1 });
});
client.on("error", (error) => console.error(`${time()}  Broker problem: ${error.message || "cannot connect"}`));
client.on("message", (topic, payload) => {
  if (payload.length === 0) return; // a cleared retained status
  const message = parseDeviceMessage(topic, payload);
  if (!message.ok) {
    // Do not print the payload: it is untrusted and could contain terminal control codes.
    console.log(`${time()}  REJECTED  ${JSON.stringify(topic)}: ${message.error}`);
  } else if (message.channel === "status") {
    const { deviceId, state } = message.data;
    const detail = message.data.state === "offline" ? ` (${message.data.reason})` : message.data.bootReason ? ` (started after: ${message.data.bootReason})` : "";
    console.log(`${time()}  ${deviceId}  ${state.toUpperCase()}${detail}`);
  } else if (message.channel === "ack") {
    console.log(`${time()}  ${message.data.deviceId}  command ${message.data.result}`);
  } else {
    const { deviceId, seq, metrics } = message.data;
    const text = "ph" in metrics
      ? `pH ${show(metrics.ph)}  TDS ${show(metrics.tdsPpm, " ppm")}  ${show(metrics.tempC, " °C")}`
      : `${show(metrics.voltageV, " V")}  ${show(metrics.currentA, " A")}  ${show(metrics.powerKw, " kW")}  total ${show(metrics.energyKwh, " kWh")}`;
    console.log(`${time()}  ${deviceId}  #${seq}  ${text}`);
  }
});
process.on("SIGINT", () => client.end(false, () => process.exit(0)));
