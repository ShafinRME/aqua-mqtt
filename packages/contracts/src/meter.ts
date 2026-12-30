// The energy meter's Modbus registers, used by the simulated meter and the gateway.
//
// This is our own list, not a copy of one real product. The format is common for
// three-phase meters: input registers (function 04), each value a 32-bit float in two
// registers, high word first. For a real meter, change the addresses to those in its manual.
export const METER_REGISTERS = {
  voltageL1: 0,
  voltageL2: 2,
  voltageL3: 4,
  currentL1: 6,
  currentL2: 8,
  currentL3: 10,
  powerW: 12,
  powerFactor: 14,
  energyKwh: 16, // a counter that only goes up, like the number on the meter's display
} as const;
export type MeterValues = Record<keyof typeof METER_REGISTERS, number>;

/** All values are read with one request, so they belong to the same moment. */
export const METER_REGISTER_COUNT = 18;
const names = Object.keys(METER_REGISTERS) as (keyof MeterValues)[];

export function encodeMeter(values: MeterValues): Uint8Array {
  const view = new DataView(new ArrayBuffer(METER_REGISTER_COUNT * 2));
  for (const name of names) view.setFloat32(METER_REGISTERS[name] * 2, values[name]); // high byte first
  return new Uint8Array(view.buffer);
}

export function decodeMeter(bytes: Uint8Array): MeterValues {
  if (bytes.length !== METER_REGISTER_COUNT * 2) throw new Error("the meter sent an unexpected number of bytes");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Object.fromEntries(names.map((name) => [name, view.getFloat32(METER_REGISTERS[name] * 2)])) as MeterValues;
}
