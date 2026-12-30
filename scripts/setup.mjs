// Creates everything private: .env with random passwords, the broker's password file,
// access rules and certificates, and the firmware settings.
// Safe to run again: existing passwords and certificates are kept.
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCertificates } from "./certificates.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(root, ".env");
const generated = join(root, "infra/mosquitto/generated");
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const devices = JSON.parse(readFileSync(join(root, "infra/devices.json"), "utf8"));
for (const { id, site } of devices) {
  if (!ID.test(id) || !ID.test(site) || id.length > 40 || site.length > 40) fail(`infra/devices.json: invalid device ${JSON.stringify(id)}`);
  if (id.startsWith("svc-")) fail("infra/devices.json: names starting with svc- are reserved");
}
if (new Set(devices.map((d) => d.id)).size !== devices.length) fail("infra/devices.json: every device needs its own ID");
// Used only by the automated tests, which work on their own temporary sites.
const testDevice = { id: "test-device", site: "+" };
const allDevices = process.argv.includes("--production") ? devices : [...devices, testDevice];
const passwordName = (id) => `MQTT_DEVICE_${id.toUpperCase().replaceAll("-", "_")}_PASSWORD`;

// ---- .env
const parse = (text) =>
  Object.fromEntries(
    text
      .split(/\r?\n/)
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
let existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
// Before TLS was added, the broker used port 1883 without encryption.
const beforeTls = existing;
existing = existing
  .replace(/^MQTT_URL=mqtt:\/\/127\.0\.0\.1:1883(\r?)$/m, "MQTT_URL=mqtts://127.0.0.1:8883$1")
  .replace(/^FW_MQTT_PORT=1883(\r?)$/m, "FW_MQTT_PORT=8883$1");
const current = parse(existing);
const wanted = {
  ...parse(readFileSync(join(root, ".env.example"), "utf8")),
  ...Object.fromEntries(allDevices.map((d) => [passwordName(d.id), ""])),
};
const added = [];
for (const [name, defaultValue] of Object.entries(wanted)) {
  // An empty password is always replaced; other settings may be empty on purpose.
  const isPassword = name.endsWith("_PASSWORD");
  if (isPassword ? current[name] : name in current) continue;
  current[name] = isPassword ? randomBytes(24).toString("base64url") : defaultValue;
  added.push(name);
}
if (added.length > 0 || existing !== beforeTls) {
  // Keep any extra lines the user wrote; replace only empty or missing values.
  const kept = existing.split(/\r?\n/).filter((l) => l && !added.some((n) => l.startsWith(`${n}=`)));
  const lines = kept.length > 0 ? kept : ["# Created by `pnpm run setup`. Private: never commit or share."];
  writeFileSync(envPath, [...lines, ...added.map((n) => `${n}=${current[n]}`), ""].join("\n"), { mode: 0o600 });
}

// ---- Broker: passwords, access rules, certificates
mkdirSync(generated, { recursive: true });
// Mosquitto's own format: $7$<iterations>$<salt>$<PBKDF2-SHA512 hash>
const hash = (password) => {
  const iterations = 10_000;
  const salt = randomBytes(12);
  const key = pbkdf2Sync(password, salt, iterations, 64, "sha512");
  return `$7$${iterations}$${salt.toString("base64")}$${key.toString("base64")}`;
};
const users = [
  ["svc-backend", current.MQTT_BACKEND_PASSWORD],
  ["svc-health", current.MQTT_HEALTH_PASSWORD],
  ...allDevices.map((d) => [d.id, current[passwordName(d.id)]]),
];
writeFileSync(join(generated, "passwd"), users.map(([user, password]) => `${user}:${hash(password)}\n`).join(""), { mode: 0o600 });

const deviceRules = allDevices.map(({ id, site }) => {
  const topic = `aquamqtt/v1/${site}/${id}`;
  const comment = id === testDevice.id ? "# Automated tests only\n" : "";
  return `${comment}user ${id}\ntopic write ${topic}/telemetry\ntopic write ${topic}/status\ntopic write ${topic}/ack\ntopic read ${topic}/command\n`;
});
writeFileSync(
  join(generated, "acl"),
  `# Created by \`pnpm run setup\` from infra/mosquitto/acl and infra/devices.json\n\n${readFileSync(join(root, "infra/mosquitto/acl"), "utf8")}\n${deviceRules.join("\n")}`,
);

const certificateNames = ["localhost", "127.0.0.1", "mosquitto", current.FW_MQTT_HOST].filter((n, i, all) => n && all.indexOf(n) === i);
const certificates = await createCertificates(generated, certificateNames);
// The broker runs as its own user and must read these files. On Linux, only the owner
// can open the folder, so other users of this computer still cannot reach them.
chmodSync(generated, 0o700);
for (const name of ["passwd", "acl", "server.crt", "server.key", "ca.crt"]) chmodSync(join(generated, name), 0o644);

// ---- Firmware
const port = Number(current.FW_MQTT_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail("FW_MQTT_PORT in .env must be a port number");
const board = devices.find((d) => d.id === "esp32-well-01");
if (!board) fail("infra/devices.json: esp32-well-01 is missing");
const cString = (value) => `"${value.replace(/[\\"]/g, "\\$&")}"`;
writeFileSync(
  join(root, "firmware/esp32/include/secrets.h"),
  `// Created by \`pnpm run setup\` from .env. Private: never commit or share.
#pragma once
#define FW_WIFI_SSID ${cString(current.FW_WIFI_SSID)}
#define FW_WIFI_PASS ${cString(current.FW_WIFI_PASS)}
#define FW_SITE ${cString(board.site)}
#define FW_DEVICE_ID ${cString(board.id)}
#define FW_MQTT_HOST ${cString(current.FW_MQTT_HOST)}
#define FW_MQTT_PORT ${port}
#define FW_MQTT_PASSWORD ${cString(current[passwordName(board.id)])}
// The only certificate authority the device trusts
#define FW_MQTT_CA ${cString(readFileSync(join(generated, "ca.crt"), "utf8")).replaceAll("\n", "\\n")}
`,
  { mode: 0o600 },
);

console.log(added.length > 0 ? `.env: added ${added.length} values` : ".env: already complete, passwords kept");
console.log(`Broker logins: ${users.length} (passwords stored as hashes), each device limited to its own topics`);
console.log(`Certificates: ${certificates}`);
console.log("Firmware settings: firmware/esp32/include/secrets.h");
console.log("If something changed: `docker compose restart mosquitto`, and `pnpm run fw:build` for the ESP32.");
