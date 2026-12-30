// The online demo has no server. This file answers the dashboard's requests inside the
// browser, with the project's own simulators and alarm rules and invented data.
import type { DeviceKind, Metric, Output, Telemetry } from "@aqua/contracts";
import { decideAlarms, type Limits } from "../../../backend/src/alarm-rules.ts";
import { toMetrics } from "../../../gateway/src/metrics.ts";
import { EnergyModel } from "../../../meter/src/energy.ts";
import { seededRandom, WaterModel } from "../../../simulator/src/water.ts";
import type { Alarm, CommandRecord, Device, Health, History, Limit, Point, Summary } from "../api.ts";
import { METRICS } from "../metrics.ts";

const HOUR = 3_600_000;
const LIVE_MS = 5000;
const PAST_STEP_MS = 30_000;
const OFFLINE_ALARM_MS = 30_000;
const STEPS: Record<string, number> = { 15: 10, 60: 20, 360: 90, 1440: 360 };
// The same starting values as in the database
const LIMITS: (Limits & Limit)[] = [
  { metric: "ph", low: 6.5, high: 8.5, deadband: 0.1 },
  { metric: "tdsPpm", low: null, high: 1000, deadband: 20 },
  { metric: "tempC", low: null, high: 35, deadband: 0.5 },
  { metric: "voltageV", low: 207, high: 253, deadband: 3 },
  { metric: "powerKw", low: null, high: 5, deadband: 0.2 },
];

type Values = Partial<Record<Metric, number | null>>;
interface Simulated {
  id: string;
  kind: DeviceKind;
  measure: (time: number, elapsedMs: number) => Telemetry["metrics"];
  readings: { time: number; values: Values }[];
  outputs: Record<Output, boolean> | null;
  offlineSince: number | null;
  onlineSince: number;
}

export type Problem = "acid" | "phase-loss" | "connection";

export class DemoServer {
  private readonly started = Date.now() - 24 * HOUR;
  private readonly wells = [1, 2, 3].map((seed) => new WaterModel(seededRandom(seed)));
  private readonly energy = new EnergyModel(seededRandom(4));
  private readonly listeners = new Set<(type: string, data: unknown) => void>();
  private readonly alarms: Alarm[] = [];
  private readonly commands: (CommandRecord & { deviceId: string })[] = [];
  private seq = 0;
  private nextId = 1;
  private readonly devices: Simulated[] = [
    ...["esp32-well-01", "sim-well-01", "sim-well-02"].map((id, i) =>
      this.device(id, "water", () => this.wells[i]!.next(), { pump: i === 1, led: false })),
    this.device("meter-01", "energy", (time, elapsed) => toMetrics(this.energy.next((time - this.started) / 1000, elapsed / 1000)), null),
  ];

  constructor() {
    let time = this.started;
    for (; time < Date.now() - LIVE_MS; time += PAST_STEP_MS) for (const device of this.devices) this.read(device, time, PAST_STEP_MS);
    setInterval(() => this.tick(), LIVE_MS);
  }

  private device(id: string, kind: DeviceKind, measure: Simulated["measure"], outputs: Simulated["outputs"]): Simulated {
    return { id, kind, measure, outputs, readings: [], offlineSince: null, onlineSince: this.started };
  }

  listen(listener: (type: string, data: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private send(type: string, data: unknown): void {
    for (const listener of this.listeners) listener(type, data);
  }

  /** Starts or ends one of the problems a visitor can try. */
  setProblem(problem: Problem, on: boolean): void {
    if (problem === "acid") this.wells[2]!.fault = on ? "acid" : "none";
    if (problem === "phase-loss") this.energy.fault = on ? "phase-loss" : "none";
    if (problem === "connection") {
      const device = this.devices[0]!;
      device.offlineSince = on ? Date.now() : null;
      if (!on) {
        device.onlineSince = Date.now();
        this.closeAlarm(device.id, "connection", "offline");
      }
      this.send("status", {});
    }
  }

  private tick(): void {
    const now = Date.now();
    for (const device of this.devices) {
      if (device.offlineSince === null) this.read(device, now, LIVE_MS);
      else if (now - device.offlineSince >= OFFLINE_ALARM_MS) this.openAlarm(device.id, "connection", "offline", null);
    }
  }

  private read(device: Simulated, time: number, elapsedMs: number): void {
    const metrics = device.measure(time, elapsedMs);
    const values: Values = metrics;
    device.readings.push({ time, values });
    if (device.readings[0]!.time < time - 25 * HOUR) device.readings.shift();
    for (const limit of LIMITS) {
      const { metric } = limit;
      if (!(metric in values)) continue;
      const value = values[metric] ?? null;
      const active = this.alarms.filter((a) => a.deviceId === device.id && a.source === metric && !a.closedAt);
      const recent = device.readings.slice(-3).reverse().map((r) => r.values[metric] ?? null);
      const { open, close } = decideAlarms(limit, recent, new Set(active.map((a) => a.type)));
      for (const alarm of active) {
        if (value !== null && alarm.worstValue !== null) alarm.worstValue = alarm.type === "low" ? Math.min(alarm.worstValue, value) : Math.max(alarm.worstValue, value);
      }
      for (const type of close) this.closeAlarm(device.id, metric, type);
      for (const type of open) this.openAlarm(device.id, metric, type, value);
    }
    this.send("reading", { deviceId: device.id, ts: new Date(time).toISOString(), seq: this.seq++, metrics });
  }

  private openAlarm(deviceId: string, source: Alarm["source"], type: Alarm["type"], value: number | null): void {
    if (this.alarms.some((a) => a.deviceId === deviceId && a.source === source && a.type === type && !a.closedAt)) return;
    this.alarms.unshift({
      id: this.nextId++, deviceId, source, type, openedAt: new Date().toISOString(), closedAt: null,
      worstValue: value, acknowledgedAt: null, acknowledgedBy: null,
    });
    this.send("alarm", {});
  }
  private closeAlarm(deviceId: string, source: Alarm["source"], type: Alarm["type"]): void {
    const alarm = this.alarms.find((a) => a.deviceId === deviceId && a.source === source && a.type === type && !a.closedAt);
    if (!alarm) return;
    alarm.closedAt = new Date().toISOString();
    this.send("alarm", {});
  }

  /** The answer to one API request. Undefined means there is no such address. */
  answer(method: string, path: string, query: URLSearchParams, body: unknown): unknown {
    const [resource, id, part] = path.split("/");
    if (resource === "session") return { username: "guest", role: "operator", site: "demo-site" };
    if (resource === "devices" && !id) return { devices: this.devices.map((d) => this.describe(d)) };
    if (resource === "limits") return { limits: LIMITS };
    if (resource === "alarms" && !id) return { alarms: this.alarms.filter((a) => query.get("state") === "all" || !a.closedAt).slice(0, 100) };
    if (resource === "alarms" && part === "acknowledge") {
      const alarm = this.alarms.find((a) => a.id === Number(id));
      if (alarm) Object.assign(alarm, { acknowledgedAt: new Date().toISOString(), acknowledgedBy: "guest" });
      return alarm;
    }
    const device = this.devices.find((d) => d.id === id);
    if (resource !== "devices" || !device) return undefined;
    if (part === "history") return this.history(device, Number(query.get("minutes")));
    if (part === "health") return this.health(device);
    if (part === "commands" && method === "GET") return { commands: this.commands.filter((c) => c.deviceId === id).slice(0, 5) };
    if (part === "commands") return this.command(device, body as { target: Output; on: boolean });
    return undefined;
  }

  private command(device: Simulated, { target, on }: { target: Output; on: boolean }): CommandRecord {
    const command = {
      id: String(this.nextId++), deviceId: device.id, target, on, sentBy: "guest", sentAt: new Date().toISOString(), result: "waiting" as CommandRecord["result"],
    };
    this.commands.unshift(command);
    setTimeout(() => {
      if (device.outputs) device.outputs[target] = on;
      command.result = "done";
      this.send("command", {});
    }, 900);
    return command;
  }

  private describe(d: Simulated): Device {
    const latest = d.readings.at(-1)!;
    return {
      deviceId: d.id,
      kind: d.kind,
      state: d.offlineSince === null ? "online" : "offline",
      stateReason: d.offlineSince === null ? null : "connection_lost",
      stateSince: new Date(d.offlineSince ?? d.onlineSince).toISOString(),
      lastSeenAt: new Date(latest.time).toISOString(),
      silent: false,
      firmware: d.kind === "energy" ? "gateway-0.1.0" : d.id.startsWith("esp32") ? "esp32-0.4.0" : "simulator-0.2.0",
      bootReason: d.id.startsWith("esp32") ? "power_on" : null,
      pumpOn: d.outputs?.pump ?? null,
      ledOn: d.outputs?.led ?? null,
      latestReading: { ...latest.values, measuredAt: new Date(latest.time).toISOString() },
    };
  }

  private health(d: Simulated): Health {
    const since = Date.now() - 24 * HOUR;
    const recent = d.readings.filter((r) => r.time > since);
    const energy = recent.map((r) => r.values.energyKwh ?? 0);
    return {
      received: recent.length,
      missing: 0,
      starts: 1,
      connectionLosses: this.alarms.filter((a) => a.deviceId === d.id && a.type === "offline").length,
      ...(d.kind === "energy" && { energyUsedKwh: energy.at(-1)! - energy[0]! }),
    };
  }

  private history(d: Simulated, minutes: number): History {
    // Older demo readings are 30 s apart, so a smaller step would leave holes.
    const stepSeconds = Math.max(STEPS[minutes] ?? 20, PAST_STEP_MS / 1000);
    const step = stepSeconds * 1000;
    const groups = new Map<number, Values[]>();
    for (const { time, values } of d.readings) {
      if (time < Date.now() - minutes * 60_000 - step) continue;
      const at = Math.floor(time / step) * step;
      groups.set(at, [...(groups.get(at) ?? []), values]);
    }
    const points = [...groups].map(([at, list]) => {
      const point: Point = { at: new Date(at).toISOString() };
      for (const { key } of METRICS[d.kind]) {
        const numbers = list.flatMap((v) => v[key] ?? []);
        const average = numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
        const summary: Summary | null = numbers.length > 0 ? [Math.min(...numbers), average, Math.max(...numbers)] : null;
        point[key] = summary;
      }
      return point;
    });
    return { stepSeconds, lateSeconds: 0, points };
  }
}
