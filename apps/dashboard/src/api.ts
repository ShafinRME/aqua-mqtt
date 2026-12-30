import type { DeviceKind, Metric, Output, Status } from "@aqua/contracts";

export type Values = Record<Metric, number | null>;

export interface Session { username: string; role: "viewer" | "operator"; site: string }
export interface Limit { metric: Metric; low: number | null; high: number | null }
export interface Alarm {
  id: number;
  deviceId: string;
  source: Metric | "connection";
  type: "low" | "high" | "sensor_fault" | "offline";
  openedAt: string;
  closedAt: string | null;
  worstValue: number | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
}
export interface CommandRecord {
  id: string;
  target: Output;
  on: boolean;
  sentBy: string;
  sentAt: string;
  result: "waiting" | "done" | "rejected" | "not_sent" | "no_answer";
}
export interface Health {
  received: number;
  missing: number;
  starts: number;
  connectionLosses: number;
  /** Energy meters only */
  energyUsedKwh?: number;
}
export interface Device {
  deviceId: string;
  /** null until the first reading */
  kind: DeviceKind | null;
  state: Status["state"] | null;
  stateReason: string | null;
  stateSince: string | null;
  lastSeenAt: string | null;
  silent: boolean;
  firmware: string | null;
  bootReason: string | null;
  /** What the device itself reports; null if it cannot be switched. */
  pumpOn: boolean | null;
  ledOn: boolean | null;
  latestReading: (Partial<Values> & { measuredAt: string }) | null;
}
/** Lowest, average and highest value in one step of the chart. */
export type Summary = [low: number, average: number, high: number];
export type Point = { at: string } & Partial<Record<Metric, Summary | null>>;
export interface History { stepSeconds: number; lateSeconds: number; points: Point[] }

export const RANGES = [
  { minutes: 15, label: "15 min" },
  { minutes: 60, label: "1 hour" },
  { minutes: 360, label: "6 hours" },
  { minutes: 1440, label: "24 hours" },
] as const;
export type Minutes = (typeof RANGES)[number]["minutes"];

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, options);
  } catch {
    throw new ApiError(0, "Cannot reach the server. Check that the backend is running.");
  }
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, body?.error ?? "The server returned an error.");
  return body as T;
}

export const api = {
  session: () => request<Session>("session"),
  login: (username: string, password: string) =>
    request<unknown>("login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<null>("logout", { method: "POST" }),
  devices: () => request<{ devices: Device[] }>("devices").then((r) => r.devices),
  alarms: () => request<{ alarms: Alarm[] }>("alarms?limit=500").then((r) => r.alarms),
  alarmHistory: () => request<{ alarms: Alarm[] }>("alarms?state=all&limit=100").then((r) => r.alarms),
  acknowledge: (id: number) => request<Alarm>(`alarms/${id}/acknowledge`, { method: "POST" }),
  health: (deviceId: string) => request<Health>(`devices/${deviceId}/health`),
  commands: (deviceId: string) => request<{ commands: CommandRecord[] }>(`devices/${deviceId}/commands`).then((r) => r.commands),
  command: (deviceId: string, target: Output, on: boolean) =>
    request<CommandRecord>(`devices/${deviceId}/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target, on }),
    }),
  limits: () => request<{ limits: Limit[] }>("limits").then((r) => r.limits),
  history: (deviceId: string, minutes: Minutes) => request<History>(`devices/${deviceId}/history?minutes=${minutes}`),
};
