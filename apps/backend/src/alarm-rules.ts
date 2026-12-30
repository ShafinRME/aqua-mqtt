export type MetricAlarm = "low" | "high" | "sensor_fault";
export interface Limits { low: number | null; high: number | null; deadband: number }

/** One odd reading is often noise, so a problem must repeat before it is an alarm. */
export const READINGS_TO_CONFIRM = 3;

/**
 * Decides which alarms of one sensor start or end.
 * `recent` holds the latest readings, newest first; null means the sensor failed.
 */
export function decideAlarms(limits: Limits, recent: (number | null)[], active: ReadonlySet<string>) {
  const { low, high, deadband } = limits;
  const value = recent[0] ?? null;
  const confirmed = (isBad: (v: number | null) => boolean) =>
    recent.length >= READINGS_TO_CONFIRM && recent.slice(0, READINGS_TO_CONFIRM).every(isBad);

  // While the sensor is broken we cannot know that a low or high value has ended.
  const rules: Record<MetricAlarm, { starts: boolean; ends: boolean }> = {
    low: {
      starts: low !== null && confirmed((v) => v !== null && v < low),
      ends: low === null || (value !== null && value >= low + deadband),
    },
    high: {
      starts: high !== null && confirmed((v) => v !== null && v > high),
      ends: high === null || (value !== null && value <= high - deadband),
    },
    sensor_fault: { starts: confirmed((v) => v === null), ends: value !== null },
  };
  const types = Object.keys(rules) as MetricAlarm[];
  return {
    open: types.filter((t) => !active.has(t) && rules[t].starts),
    close: types.filter((t) => active.has(t) && rules[t].ends),
  };
}
