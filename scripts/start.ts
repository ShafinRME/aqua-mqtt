// Starts the whole system in one terminal: `pnpm start`
// Optional: --fault acid | ph-sensor (a well) or phase-loss | overload (the energy meter)
import { type ChildProcess, execSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { FAULTS as METER_FAULTS } from "../apps/meter/src/energy.ts";
import { FAULTS as WELL_FAULTS } from "../apps/simulator/src/water.ts";

const { values } = parseArgs({ options: { fault: { type: "string", default: "none" } } });
const faults: readonly string[] = [...new Set([...WELL_FAULTS, ...METER_FAULTS])];
if (!faults.includes(values.fault)) {
  console.error(`--fault must be one of: ${faults.join(", ")}`);
  process.exit(1);
}
const faultFor = (list: readonly string[]) => (list.includes(values.fault) ? ["--fault", values.fault] : []);
const programs: [name: string, args: string[]][] = [
  ["backend", ["apps/backend/src/main.ts"]],
  ["meter", ["apps/meter/src/main.ts", ...faultFor(METER_FAULTS)]],
  ["gateway", ["apps/gateway/src/main.ts"]],
  ["simulator", ["apps/simulator/src/main.ts", ...faultFor(WELL_FAULTS)]],
];

try {
  execSync("docker compose --progress quiet up -d --wait", { stdio: ["ignore", "ignore", "inherit"] });
  execSync("pnpm run migrate", { stdio: ["ignore", "ignore", "inherit"] });
  execSync("pnpm run dashboard:build", { stdio: "ignore" });
} catch {
  console.error("Could not start. Is Docker Desktop running, and did you run `pnpm run setup`?");
  process.exit(1);
}

let stopping = false;
const running = new Map<string, ChildProcess>();
function stopAll(): void {
  stopping = true;
  for (const child of running.values()) child.kill();
}
for (const [name, args] of programs) {
  const child = spawn(process.execPath, ["--import", "tsx", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  running.set(name, child);
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => console.log(`${name.padEnd(9)} | ${line}`));
  }
  child.on("exit", () => {
    running.delete(name);
    if (stopping) return;
    // Half a system would be confusing, so all of it stops.
    console.error(`${name} stopped, so everything is being stopped. The reason is above.`);
    process.exitCode = 1;
    stopAll();
  });
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log("Stopping...");
    // Ctrl+C reaches the programs directly, so they can say goodbye. This is only for one that hangs.
    if (signal === "SIGTERM") stopAll();
    else setTimeout(stopAll, 10_000).unref();
  });
}
