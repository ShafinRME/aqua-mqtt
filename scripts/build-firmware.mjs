// Compiles the ESP32 firmware inside Docker, so no ESP32 tools are needed on this computer.
// The first run downloads the ESP32 compiler and takes several minutes; later runs are quick.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const project = join(root, "firmware/esp32");
const image = "aqua-mqtt-fw-builder";

const docker = (...args) => {
  const { status, error } = spawnSync("docker", args, { stdio: "inherit", cwd: root });
  if (error || status !== 0) {
    console.error(error ? "Docker was not found. Is Docker Desktop running?" : "The build failed; see the message above.");
    process.exit(1);
  }
};

if (!existsSync(join(project, "include/secrets.h"))) {
  console.error("include/secrets.h is missing; run `pnpm run setup` first");
  process.exit(1);
}

docker("build", "--quiet", "-t", image, "firmware/builder");
// Build files stay in a Docker volume because that is much faster than a Windows folder.
docker(
  "run", "--rm",
  "-v", "aqua-mqtt-pio:/root/.platformio",
  "-v", "aqua-mqtt-pio-work:/work",
  "-v", `${project}:/project`,
  "-e", "PLATFORMIO_WORKSPACE_DIR=/work",
  "-e", "PLATFORMIO_SETTING_ENABLE_TELEMETRY=No",
  image, "sh", "-c",
  "pio run && mkdir -p build && cd /work/build/esp32dev && cp firmware.bin firmware.elf bootloader.bin partitions.bin /project/build/",
);
console.log("\nFirmware is ready in firmware/esp32/build");
