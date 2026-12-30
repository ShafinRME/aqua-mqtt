import { type Ack, type Command, commandSchema } from "@aqua/contracts";
import { DeviceConnection } from "@aqua/device-client";
import type { WaterModel } from "./water.ts";

export interface DeviceOptions {
  url: string;
  site: string;
  deviceId: string;
  password: string;
  ca: Buffer;
  intervalMs: number;
  water: WaterModel;
  log?: (message: string) => void;
  /** Called when retrying cannot help: wrong login, or another simulator took over this device. */
  onRefused?: () => void;
}

const FIRMWARE = "simulator-0.2.0";
const PUMP_OFFLINE_LIMIT_MS = 60_000;

export class SimulatedDevice {
  private connection?: DeviceConnection;
  private timer?: NodeJS.Timeout;
  private readonly outputs = { pump: false, led: false };
  private pumpTimer?: NodeJS.Timeout;

  constructor(private readonly options: DeviceOptions) {}

  start(): void {
    const { water, intervalMs, onRefused, ...rest } = this.options;
    const { deviceId } = rest;
    const connection = new DeviceConnection({
      ...rest,
      status: () => ({ v: 1, deviceId, state: "online", ts: new Date().toISOString(), firmware: FIRMWARE, outputs: this.outputs }),
      onRefused: () => {
        clearInterval(this.timer);
        onRefused?.();
      },
      onConnect: () => clearTimeout(this.pumpTimer),
      onClose: () => {
        // Same safety rule as the ESP32: a pump nobody can control must not keep running.
        clearTimeout(this.pumpTimer);
        this.pumpTimer = setTimeout(() => {
          if (this.outputs.pump) connection.log("no connection for 60 s; pump stopped");
          this.outputs.pump = false;
        }, PUMP_OFFLINE_LIMIT_MS).unref();
      },
      onCommand: (payload) => this.handleCommand(connection, payload),
    });
    this.connection = connection;
    connection.publishReading(water.next());
    this.timer = setInterval(() => connection.publishReading(water.next()), intervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.connection?.stop();
  }

  private handleCommand(connection: DeviceConnection, payload: Buffer): void {
    let command: Command;
    try {
      command = commandSchema.parse(JSON.parse(payload.toString()));
    } catch {
      connection.log("ignored a command that is not valid");
      return;
    }
    this.outputs[command.target] = command.on;
    connection.log(`${command.target} ${command.on ? "on" : "off"}`);
    connection.publishStatus();
    const ack: Ack = { v: 1, deviceId: this.options.deviceId, id: command.id, result: "done" };
    void connection.publish("ack", ack);
  }
}
