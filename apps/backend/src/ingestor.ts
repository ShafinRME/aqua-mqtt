// Moves device messages from the broker to the database.
//
// A message is confirmed to the broker only after it is saved. If the database
// is down we disconnect, and the broker keeps the messages until we return.
// A message can therefore arrive twice, which the database key makes harmless.
import { setTimeout as sleep } from "node:timers/promises";
import { parseDeviceMessage, TOPIC_ROOT } from "@aqua/contracts";
import mqtt, { type IPublishPacket, type MqttClient } from "mqtt";
import type { Pool } from "pg";
import { saveAck } from "./commands.ts";
import { BurstLimiter } from "./rate-limit.ts";
import { type LiveEvent, openOfflineAlarms, saveReading, saveStatus } from "./store.ts";

const SESSION_SECONDS = 7 * 24 * 3600; // how long the broker keeps messages for us
const MAX_CLOCK_AHEAD_MS = 5 * 60_000;
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
const MAX_REJECTIONS_LOGGED = 5; // per summary, so a faulty device cannot flood the log
const SESSION_TAKEN_OVER = 0x8e;

export interface IngestorOptions {
  url: string;
  username: string;
  password: string;
  /** The certificate authority that must have signed the broker's certificate. */
  ca: Buffer;
  /** The broker's queue belongs to this ID, so it must stay the same after a restart. */
  clientId: string;
  /** Only this site is saved, so a device cannot fill the database with invented sites. */
  site: string;
  db: Pool;
  /** How long a device may be disconnected before it is an alarm. */
  offlineAlarmMs?: number;
  /** Messages accepted from each device, so a faulty one cannot fill the database. */
  deviceLimit?: { burst: number; perSecond: number };
  log?: (message: string) => void;
  /** Called after something new is saved. */
  onEvent?: (event: LiveEvent) => void;
  /** Called when another backend with the same client ID takes our place. */
  onReplaced?: () => void;
}

export class Ingestor {
  readonly totals = { saved: 0, duplicates: 0, rejected: 0 };
  // As large as the broker's queue, so readings kept during an outage always fit.
  private readonly limiter: BurstLimiter;
  private reported = { ...this.totals };
  private client?: MqttClient;
  private readonly stopping = new AbortController();
  private retryMs = FIRST_RETRY_MS;
  private lastError = "";
  private summaryTimer?: NodeJS.Timeout;
  private offlineTimer?: NodeJS.Timeout;

  constructor(private readonly options: IngestorOptions) {
    const { burst, perSecond } = options.deviceLimit ?? { burst: 20_000, perSecond: 20 };
    this.limiter = new BurstLimiter(burst, perSecond);
  }

  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  /** Sends a message once. Fails at once if the broker is not connected. */
  async publish(topic: string, payload: string): Promise<void> {
    if (!this.client?.connected) throw new Error("not connected to the broker");
    await this.client.publishAsync(topic, payload, { qos: 0 });
  }

  async start(): Promise<void> {
    this.summaryTimer = setInterval(() => this.logSummary(), 10_000);
    const { db, site, offlineAlarmMs = 30_000 } = this.options;
    this.offlineTimer = setInterval(() => {
      if (!this.connected) return; // we cannot know the state of the devices
      // If the database is down, the next check finds the same devices.
      openOfflineAlarms(db, site, offlineAlarmMs).then((events) => this.announce(events), () => {});
    }, Math.min(5000, offlineAlarmMs));
    await this.connectWhenDatabaseReady();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearInterval(this.summaryTimer);
    clearInterval(this.offlineTimer);
    const client = this.client;
    this.client = undefined;
    await client?.endAsync();
    this.logSummary();
  }

  private async connectWhenDatabaseReady(): Promise<void> {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      try {
        await this.options.db.query("SELECT FROM readings LIMIT 1");
        break;
      } catch (error) {
        this.logOnce(`database not ready (${describe(error)}); retrying`);
      }
      await this.waitBeforeRetry();
    }
    if (!signal.aborted) this.connectToBroker();
  }

  private async waitBeforeRetry(): Promise<void> {
    await sleep(this.retryMs, undefined, { signal: this.stopping.signal }).catch(() => {});
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }

  private connectToBroker(): void {
    const { url, username, password, ca, clientId, site } = this.options;
    const client = mqtt.connect(url, {
      protocolVersion: 5,
      clientId,
      username,
      password,
      ca,
      clean: false,
      properties: { sessionExpiryInterval: SESSION_SECONDS },
      keepalive: 30,
      reconnectPeriod: 2000,
      queueQoSZero: false, // a command that cannot be sent now must not be sent later
    });
    this.client = client;

    client.on("connect", () => {
      this.lastError = "";
      client.subscribe(["telemetry", "status", "ack"].map((channel) => `${TOPIC_ROOT}/${site}/+/${channel}`), { qos: 1 }, (error) => {
        this.log(error ? `cannot subscribe: ${error.message}` : "connected; saving readings");
      });
    });
    client.on("error", (error) => this.logOnce(`broker problem (${describe(error)}); retrying`));
    client.on("disconnect", (packet) => {
      if (packet.reasonCode !== SESSION_TAKEN_OVER) return;
      this.log("another backend is already running; stopping this one");
      client.end(true);
      this.options.onReplaced?.();
    });

    // mqtt.js confirms a message when `done` is called, and reads the next one after that.
    client.handleMessage = (packet, done) => {
      this.handle(packet).then(() => done(), (error) => void this.pause(client, error));
    };
  }

  /** Throws only when the database is unavailable. */
  private async handle(packet: IPublishPacket): Promise<void> {
    const payload = Buffer.from(packet.payload);
    if (payload.length === 0) return; // a cleared retained status
    const message = parseDeviceMessage(packet.topic, payload);
    if (!message.ok) return this.reject(packet.topic, message.error);
    if (!this.limiter.take(message.data.deviceId)) return this.reject(packet.topic, "the device sends too much");
    try {
      if (message.channel === "status") {
        this.announce(await saveStatus(this.options.db, message.site, message.data));
      } else if (message.channel === "ack") {
        this.announce(await saveAck(this.options.db, message.site, message.data));
      } else if (Date.parse(message.data.ts) > Date.now() + MAX_CLOCK_AHEAD_MS) {
        return this.reject(packet.topic, "the device clock is ahead");
      } else {
        const events = await saveReading(this.options.db, message.site, message.data);
        this.totals[events ? "saved" : "duplicates"]++;
        this.announce(events ?? []);
      }
      this.retryMs = FIRST_RETRY_MS;
    } catch (error) {
      // Classes 22 and 23: the data itself is bad, so trying again cannot help.
      if (/^2[23]/.test(String((error as { code?: string }).code))) return this.reject(packet.topic, describe(error));
      throw error;
    }
  }

  private announce(events: LiveEvent[]): void {
    for (const event of events) {
      if (event.type === "alarm") {
        const { deviceId, source, type, triggerValue, closedAt } = event.data;
        const value = triggerValue === null ? "" : ` (started at ${triggerValue})`;
        this.log(`${closedAt ? "alarm ended" : "ALARM"}  ${deviceId}  ${source} ${type}${value}`);
      }
      if (event.type === "command") {
        const { deviceId, target, on, result, sentBy } = event.data;
        this.log(`command  ${deviceId}  ${target} ${on ? "on" : "off"}: ${result} (sent by ${sentBy})`);
      }
      this.options.onEvent?.(event);
    }
  }

  private async pause(client: MqttClient, error: unknown): Promise<void> {
    if (this.client !== client) return; // stopping, or already paused
    this.client = undefined;
    client.end(true);
    this.log(`cannot save (${describe(error)}); the broker keeps new messages until the database is back`);
    await this.waitBeforeRetry();
    await this.connectWhenDatabaseReady();
  }

  private reject(topic: string, reason: string): void {
    this.totals.rejected++;
    // JSON.stringify, because the text can contain terminal control codes.
    if (this.totals.rejected - this.reported.rejected <= MAX_REJECTIONS_LOGGED) {
      this.log(`rejected ${JSON.stringify(topic)}: ${JSON.stringify(reason)}`);
    }
  }

  private logSummary(): void {
    const { saved, duplicates, rejected } = this.totals;
    const before = this.reported;
    this.reported = { ...this.totals };
    const [s, d, r] = [saved - before.saved, duplicates - before.duplicates, rejected - before.rejected];
    if (s + d + r > 0) this.log(`saved ${s}, duplicates ignored ${d}, rejected ${r} (total saved ${saved})`);
  }

  private logOnce(message: string): void {
    if (message !== this.lastError) this.log(message);
    this.lastError = message;
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

function describe(error: unknown): string {
  const { code, message } = error as { code?: string | number; message?: string };
  if (code === "42P01") return "tables are missing; run `pnpm run migrate`";
  return String(code ?? (message || "unknown error"));
}
