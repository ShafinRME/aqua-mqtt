// Makes believable water readings: each value wanders around a normal level.
import type { WaterMetrics } from "@aqua/contracts";

export const FAULTS = ["none", "acid", "ph-sensor"] as const;
export type Fault = (typeof FAULTS)[number];

/** Repeatable random numbers from 0 to 1 (mulberry32), so tests give the same result every time. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));

export class WaterModel {
  private ph = 7.2;
  private tds = 320;
  private temp = 25;

  constructor(private readonly random: () => number, public fault: Fault = "none") {}

  next(): WaterMetrics {
    const noise = (size: number) => (this.random() * 2 - 1) * size;
    // Move a little toward the normal level, plus noise. "acid" pulls pH down to 4.5.
    this.ph += 0.1 * ((this.fault === "acid" ? 4.5 : 7.2) - this.ph) + noise(0.04);
    this.tds += 0.1 * (320 - this.tds) + noise(4);
    this.temp += 0.1 * (25 - this.temp) + noise(0.1);
    return {
      ph: this.fault === "ph-sensor" ? null : round(this.ph, 2),
      tdsPpm: round(this.tds, 0),
      tempC: round(this.temp, 1),
    };
  }
}
