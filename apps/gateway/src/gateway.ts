// Reads an energy meter over Modbus TCP and sends the values to the broker over MQTT.
//
// Modbus has no password and no encryption, so the gateway should stand next to the meter
// and be the only one that talks to it. It only reads; it never writes to the meter.
import type { EnergyMetrics } from "@aqua/contracts";
import { decodeMeter, METER_REGISTER_COUNT, type MeterValues } from "@aqua/contracts/meter";
import { DeviceConnection, type DeviceConnectionOptions } from "@aqua/device-client";
import modbus from "modbus-serial";
import { toMetrics } from "./metrics.ts";

const ModbusRTU = modbus.default;
type ModbusRTU = InstanceType<typeof ModbusRTU>;

const VERSION = "gateway-0.1.0";
const TIMEOUT_MS = 2000;
/** One missed answer can be noise; after this many the meter counts as offline. */
const FAILURES_BEFORE_OFFLINE = 3;

export interface GatewayOptions extends Pick<DeviceConnectionOptions, "url" | "site" | "deviceId" | "password" | "ca" | "log" | "onRefused"> {
  meter: { host: string; port: number; unit: number };
  intervalMs: number;
}

export class Gateway {
  private readonly connection: DeviceConnection;
  private meter?: ModbusRTU;
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;
  private stopped = false;
  private failures = 0;
  private meterOnline?: boolean; // unknown until the first answer or the third failure

  constructor(private readonly options: GatewayOptions) {
    const { meter: _meter, intervalMs: _interval, onRefused, ...rest } = options;
    const { deviceId } = options;
    this.connection = new DeviceConnection({
      ...rest,
      status: () =>
        this.meterOnline === false
          ? { v: 1, deviceId, state: "offline", reason: "connection_lost" }
          : { v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: VERSION },
      onRefused: () => {
        this.halt();
        onRefused?.();
      },
    });
  }

  start(): void {
    const began = Date.now();
    this.polling = this.poll().finally(() => {
      if (this.stopped) return;
      // The next poll starts only after this one has ended, so they never overlap.
      this.timer = setTimeout(() => this.start(), Math.max(0, this.options.intervalMs - (Date.now() - began)));
    });
  }

  async stop(): Promise<void> {
    this.halt();
    await this.polling;
    await this.connection.stop();
  }

  private halt(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.disconnect();
  }

  private disconnect(): void {
    const { meter } = this;
    this.meter = undefined;
    meter?.destroy(() => {});
  }

  private async poll(): Promise<void> {
    let metrics: EnergyMetrics;
    try {
      metrics = toMetrics(await this.readMeter());
    } catch (error) {
      if (this.stopped) return;
      // A new connection for the next try, so a late answer cannot be mistaken for the next one.
      this.disconnect();
      this.failures++;
      const { code, errno, message } = error as { code?: string; errno?: string | number; message?: string };
      if (this.failures === 1) this.connection.log(`no answer from the meter (${code ?? errno ?? message}); retrying`);
      if (this.failures === FAILURES_BEFORE_OFFLINE) this.setMeterOnline(false);
      return;
    }
    if (this.stopped) return;
    this.failures = 0;
    this.setMeterOnline(true);
    this.connection.publishReading(metrics);
  }

  private setMeterOnline(online: boolean): void {
    if (this.meterOnline === online) return;
    this.meterOnline = online;
    this.connection.log(online ? "reading the meter" : "the meter is offline");
    this.connection.publishStatus();
  }

  private async readMeter(): Promise<MeterValues> {
    const { host, port, unit } = this.options.meter;
    if (!this.meter?.isOpen) {
      const meter = new ModbusRTU();
      this.meter = meter;
      meter.on("error", () => {}); // the next read fails and reconnects
      meter.setTimeout(TIMEOUT_MS);
      await meter.connectTCP(host, { port, timeout: TIMEOUT_MS });
      meter.setID(unit);
    }
    const { buffer } = await this.meter.readInputRegisters(0, METER_REGISTER_COUNT);
    return decodeMeter(buffer);
  }
}
