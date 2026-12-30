// A simulated energy meter that answers over Modbus TCP: `pnpm run meter`
import { parseArgs } from "node:util";
import { encodeMeter } from "@aqua/contracts/meter";
import { EnergyModel, FAULTS, type Fault } from "./energy.ts";
import { createModbusServer } from "./modbus-server.ts";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const { values } = parseArgs({ options: { fault: { type: "string", default: "none" } } });
if (!FAULTS.includes(values.fault as Fault)) fail(`--fault must be one of: ${FAULTS.join(", ")}`);
const port = Number(process.env.MODBUS_PORT || fail("MODBUS_PORT is missing; run `pnpm run setup` first"));
const unit = Number(process.env.MODBUS_UNIT || 1);

const model = new EnergyModel(Math.random, values.fault as Fault);
const started = performance.now();
let last = started;
const measure = () => {
  const now = performance.now();
  const registers = encodeMeter(model.next((now - started) / 1000, (now - last) / 1000));
  last = now;
  return registers;
};
let registers = measure();
setInterval(() => { registers = measure(); }, 1000);

const server = createModbusServer(unit, () => registers);
server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") fail(`Port ${port} is already in use; is another meter running?`);
  // Windows reserves some port ranges, and they can change after a restart.
  if (error.code === "EACCES") fail(`The system does not allow port ${port}; change MODBUS_PORT in .env`);
  fail(error.message);
});
server.listen(port, "127.0.0.1", () => {
  console.log(`Simulated energy meter answering Modbus TCP on 127.0.0.1:${port}, unit ${unit}. Press Ctrl+C to stop.`);
  if (values.fault !== "none") console.log(`Fault: ${values.fault}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
