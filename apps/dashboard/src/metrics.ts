import type { DeviceKind, Metric } from "@aqua/contracts";

export interface MetricInfo {
  key: Metric;
  name: string;
  unit: string;
  digits: number;
  /** Ends of the small scale beside each value. */
  scale: [number, number];
  /** Smallest height of a chart, so tiny changes do not look dramatic. */
  minSpan: number;
}

/** The metrics shown with a scale and a chart. */
export const METRICS: Record<DeviceKind, MetricInfo[]> = {
  water: [
    { key: "ph", name: "pH", unit: "", digits: 2, scale: [4, 11], minSpan: 1 },
    { key: "tdsPpm", name: "TDS", unit: "ppm", digits: 0, scale: [0, 1500], minSpan: 60 },
    { key: "tempC", name: "Temperature", unit: "°C", digits: 1, scale: [0, 50], minSpan: 4 },
  ],
  energy: [
    { key: "powerKw", name: "Power", unit: "kW", digits: 2, scale: [0, 8], minSpan: 1 },
    { key: "voltageV", name: "Phase voltage", unit: "V", digits: 0, scale: [180, 280], minSpan: 20 },
    { key: "powerFactor", name: "Power factor", unit: "", digits: 2, scale: [0, 1], minSpan: 0.2 },
  ],
};
export const ALL_METRICS = [...METRICS.water, ...METRICS.energy];

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
  const days = Math.floor(seconds / 86_400);
  return `${days} day${days === 1 ? "" : "s"}`;
}

/** The time, with the date if it was not today. */
export function dateTime(time: string, now: number): string {
  const date = new Date(time);
  const today = date.toDateString() === new Date(now).toDateString();
  return today ? clock(time) : `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${clock(time)}`;
}

export const clock = (time: string | number, seconds = false) =>
  new Date(time).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: seconds ? "2-digit" : undefined });
