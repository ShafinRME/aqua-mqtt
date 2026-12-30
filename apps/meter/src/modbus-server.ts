// A small Modbus TCP server that can only be read, like a simple energy meter.
//
// Written from the Modbus specification on purpose, while the gateway uses a library:
// two independent programs that understand each other show that both follow the standard.
//
// Request:  | transaction 2 | protocol 2 (always 0) | length 2 | unit 1 | function 1 | address 2 | count 2 |
// Answer:   | transaction 2 | protocol 2            | length 2 | unit 1 | function 1 | bytes 1   | data    |
// Refusal:  the function number + 128, then one byte with the reason.
import net from "node:net";

const HEADER = 7; // up to and including the unit
const MAX_LENGTH = 254; // the largest value the specification allows
const READ_INPUT_REGISTERS = 0x04;
const MAX_REGISTERS = 125;
const REFUSED = { function: 1, address: 2, value: 3 };
const MAX_CONNECTIONS = 5; // real meters also accept only a few
const IDLE_MS = 60_000;

/** Answers one request. `registers` holds two bytes for each register. */
export function answer(pdu: Buffer, registers: Uint8Array): Buffer {
  const code = pdu[0]!;
  const refuse = (reason: number) => Buffer.from([code | 0x80, reason]);
  if (code !== READ_INPUT_REGISTERS) return refuse(REFUSED.function); // this includes every write
  if (pdu.length !== 5) return refuse(REFUSED.value);
  const address = pdu.readUInt16BE(1);
  const count = pdu.readUInt16BE(3);
  if (count < 1 || count > MAX_REGISTERS) return refuse(REFUSED.value);
  if ((address + count) * 2 > registers.length) return refuse(REFUSED.address);
  return Buffer.concat([Buffer.from([code, count * 2]), registers.subarray(address * 2, (address + count) * 2)]);
}

export function createModbusServer(unit: number, readRegisters: () => Uint8Array): net.Server {
  const server = net.createServer((socket) => {
    let received = Buffer.alloc(0);
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    socket.on("error", () => {}); // "close" follows
    socket.on("data", (chunk) => {
      // TCP is a stream: one request can arrive in pieces, or several at once.
      received = Buffer.concat([received, chunk]);
      while (received.length >= HEADER) {
        const length = received.readUInt16BE(4);
        if (received.readUInt16BE(2) !== 0 || length < 2 || length > MAX_LENGTH) return void socket.destroy(); // not Modbus
        const end = 6 + length;
        if (received.length < end) return;
        const request = received.subarray(0, end);
        received = received.subarray(end);
        if (request[6] !== unit) continue; // for another meter
        const reply = answer(request.subarray(HEADER), readRegisters());
        const header = Buffer.from(request.subarray(0, HEADER));
        header.writeUInt16BE(reply.length + 1, 4);
        socket.write(Buffer.concat([header, reply]));
      }
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}
