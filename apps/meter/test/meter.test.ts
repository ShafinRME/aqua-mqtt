import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { decodeMeter, encodeMeter, type MeterValues } from "@aqua/contracts/meter";
import { EnergyModel, type Fault } from "../src/energy.ts";
import { answer, createModbusServer } from "../src/modbus-server.ts";

const hex = (text: string) => Buffer.from(text.replaceAll(" ", ""), "hex");
const registers = hex("43660000 3f800000"); // 230.0 and 1.0 as 32-bit floats

test("answers a read with the bytes the Modbus specification asks for", () => {
  assert.deepEqual(answer(hex("04 0000 0002"), registers), hex("04 04 43660000"));
  assert.deepEqual(answer(hex("04 0002 0002"), registers), hex("04 04 3f800000"));
});
for (const [name, request, reply] of [
  ["a write to one register", "06 0000 0001", "86 01"],
  ["a write to many registers", "10 0000 0001 02 0001", "90 01"],
  ["registers that do not exist", "04 0003 0002", "84 02"],
  ["zero registers", "04 0000 0000", "84 03"],
  ["more registers than allowed", "04 0000 007e", "84 03"],
  ["an incomplete request", "04 0000", "84 03"],
] as const) {
  test(`refuses ${name}`, () => assert.deepEqual(answer(hex(request), registers), hex(reply)));
}

test("handles requests that arrive in pieces or together, and disconnects anything that is not Modbus", async (context) => {
  const server = createModbusServer(1, () => registers);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const { port } = server.address() as net.AddressInfo;
  const open = () => {
    const socket = net.connect(port, "127.0.0.1").setNoDelay(true);
    context.after(() => socket.destroy());
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => { received = Buffer.concat([received, chunk]); });
    return { socket, received: () => received };
  };
  const { socket, received } = open();
  const otherMeter = hex("0001 0000 0006 09 04 0000 0002");
  const first = hex("0002 0000 0006 01 04 0000 0002");
  const second = hex("0003 0000 0006 01 04 0002 0002");
  socket.write(Buffer.concat([otherMeter, first.subarray(0, 5)]));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(received().length, 0);
  socket.write(Buffer.concat([first.subarray(5), second]));
  while (received().length < 26) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(received(), hex("0002 0000 0007 01 04 04 43660000  0003 0000 0007 01 04 04 3f800000"));

  const web = open();
  const closed = new Promise((resolve) => web.socket.on("close", resolve));
  web.socket.write("GET / HTTP/1.1\r\n\r\n");
  await closed;
});

const run = (fault: Fault, seconds = 0): MeterValues => new EnergyModel(() => 0.5, fault).next(seconds, 1);
test("values survive the trip through the registers", () => {
  const values = run("none");
  const back = decodeMeter(encodeMeter(values));
  for (const name of Object.keys(values) as (keyof MeterValues)[]) assert.ok(Math.abs(back[name] - values[name]) < 0.001, name);
  assert.throws(() => decodeMeter(Buffer.alloc(4)));
});
test("the simulated pump runs, rests and has faults", () => {
  assert.equal(run("none").powerW, 3700);
  assert.equal(run("none", 300).powerW, 60);
  assert.equal(run("overload").powerW, 6200);
  const broken = run("phase-loss");
  assert.ok(broken.voltageL3 < 10 && broken.currentL3 === 0 && broken.currentL1 > run("none").currentL1);
});
test("the energy counter follows the power", () => {
  const model = new EnergyModel(() => 0.5);
  const before = model.next(0, 0).energyKwh;
  assert.ok(Math.abs(model.next(100, 3600).energyKwh - before - 3.7) < 1e-9); // 3.7 kW for one hour
});
