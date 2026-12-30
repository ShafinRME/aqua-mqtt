// The MQTT side of every device that is a Node.js program: the simulated wells and the
// Modbus gateway. It keeps readings while the broker is unreachable and reports online/offline.
import { randomBytes } from "node:crypto";
import { type Status, type Telemetry, topicFor } from "@aqua/contracts";
import mqtt, { type MqttClient } from "mqtt";

export interface DeviceConnectionOptions {
  url: string;
  site: string;
  deviceId: string;
  password: string;
  ca: Buffer;
  /** The current state, sent after every connection. */
  status: () => Status;
  log?: (message: string) => void;
  /** Called when retrying cannot help: wrong login, or another program took over this device. */
  onRefused?: () => void;
  onConnect?: () => void;
  onClose?: () => void;
  /** Without this, the device does not listen for commands. */
  onCommand?: (payload: Buffer) => void;
}

// Readings kept while the broker is unreachable: 1000 x 5 s is about 83 minutes.
const MAX_WAITING = 1000;
const SESSION_TAKEN_OVER = 0x8e;
const REFUSED_CODES = new Set([0x86, 0x87]); // bad username or password, not authorized

export class DeviceConnection {
  private readonly bootId = randomBytes(8).toString("hex");
  private seq = 0;
  private waiting = 0;
  private dropped = 0;
  private lastError = "";
  private readonly client: MqttClient;

  constructor(private readonly options: DeviceConnectionOptions) {
    const { url, site, deviceId, password, ca } = options;
    const lastWill: Status = { v: 1, deviceId, state: "offline", reason: "connection_lost" };
    const client = mqtt.connect(url, {
      protocolVersion: 5,
      clientId: `${site}-${deviceId}`,
      username: deviceId,
      password,
      ca,
      keepalive: 15,
      reconnectPeriod: 2000,
      // The broker publishes this for us if we disappear without saying goodbye.
      will: { topic: topicFor(site, deviceId, "status"), payload: Buffer.from(JSON.stringify(lastWill)), qos: 1, retain: true },
    });
    this.client = client;

    client.on("connect", () => {
      this.lastError = "";
      this.log("connected");
      options.onConnect?.();
      if (options.onCommand) client.subscribe(topicFor(site, deviceId, "command"), { qos: 0 });
      this.publishStatus();
    });
    client.on("message", (_topic, payload) => options.onCommand?.(payload));
    client.on("close", () => options.onClose?.());
    client.on("error", (error) => {
      const code = (error as { code?: string | number }).code;
      if (typeof code === "number" && REFUSED_CODES.has(code)) {
        this.log("login refused by the broker; run `pnpm run setup` and restart the broker");
        this.giveUp();
        return;
      }
      // Say it once, not on every retry.
      const text = String(code ?? error.message);
      if (text !== this.lastError) this.log(`cannot reach the broker (${text}); retrying`);
      this.lastError = text;
    });
    client.on("disconnect", (packet) => {
      if (packet.reasonCode !== SESSION_TAKEN_OVER) return;
      // Reconnecting would disconnect the other one, which would do the same to us, forever.
      this.log("another program started with this device name; stopping this one");
      this.giveUp();
    });
  }

  private giveUp(): void {
    this.client.end(true);
    this.options.onRefused?.();
  }

  /** Tells everyone we are going offline, then disconnects. */
  async stop(): Promise<void> {
    const { client } = this;
    if (client.connected) {
      const goodbye: Status = { v: 1, deviceId: this.options.deviceId, state: "offline", reason: "shutdown" };
      await Promise.race([this.publish("status", goodbye, true), new Promise((r) => setTimeout(r, 2000).unref())]);
    }
    await client.endAsync(!client.connected);
  }

  publishReading(metrics: Telemetry["metrics"]): void {
    const { deviceId } = this.options;
    const reading: Telemetry = { v: 1, deviceId, bootId: this.bootId, seq: this.seq++, ts: new Date().toISOString(), metrics };
    if (this.waiting >= MAX_WAITING) {
      if (this.dropped++ === 0) this.log("waiting list is full; new readings are being dropped");
      return;
    }
    this.waiting++;
    // The client keeps the message and sends it again until the broker confirms it.
    void this.publish("telemetry", reading).then(() => {
      this.waiting--;
      if (this.dropped > 0) {
        this.log(`sending again; ${this.dropped} readings were dropped`);
        this.dropped = 0;
      }
    });
  }

  /** Retained: anyone who subscribes later immediately gets the latest status. */
  publishStatus(): void {
    // While disconnected there is nothing to do: connecting sends the state of that moment.
    if (this.client.connected) void this.publish("status", this.options.status(), true);
  }

  /** QoS 1. Resolves when the broker has the message, or when the connection is closed for good. */
  publish(channel: "telemetry" | "status" | "ack", data: object, retain = false): Promise<void> {
    const { site, deviceId } = this.options;
    return new Promise((resolve) => {
      this.client.publish(topicFor(site, deviceId, channel), JSON.stringify(data), { qos: 1, retain }, () => resolve());
    });
  }

  log(message: string): void {
    this.options.log?.(`[${this.options.deviceId}] ${message}`);
  }
}
