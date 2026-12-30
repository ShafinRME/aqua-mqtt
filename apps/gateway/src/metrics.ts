import { type EnergyMetrics, energyMetricsSchema } from "@aqua/contracts";
import type { MeterValues } from "@aqua/contracts/meter";

const round = (value: number, digits: number) => Number(value.toFixed(digits));

/** Turns raw meter values into a reading. A value that cannot be true becomes null, like a failed sensor. */
export function toMetrics(v: MeterValues): EnergyMetrics {
  const raw: Record<keyof EnergyMetrics, number> = {
    // An average would hide one dead phase, so the worst phase is reported.
    voltageV: round(Math.min(v.voltageL1, v.voltageL2, v.voltageL3), 1),
    currentA: round(Math.max(v.currentL1, v.currentL2, v.currentL3), 2),
    powerKw: round(v.powerW / 1000, 3),
    powerFactor: round(v.powerFactor, 2),
    energyKwh: round(v.energyKwh, 2),
  };
  const names = Object.keys(raw) as (keyof EnergyMetrics)[];
  return Object.fromEntries(
    names.map((name) => [name, energyMetricsSchema.shape[name].safeParse(raw[name]).data ?? null]),
  ) as EnergyMetrics;
}
