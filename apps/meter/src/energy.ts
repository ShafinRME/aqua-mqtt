// Makes believable values for the electricity supply of one 3.7 kW well pump.
import type { MeterValues } from "@aqua/contracts/meter";

export const FAULTS = ["none", "phase-loss", "overload"] as const;
export type Fault = (typeof FAULTS)[number];

const RUN_SECONDS = 240;
const REST_SECONDS = 120;

export class EnergyModel {
  private energyKwh = 1250;

  constructor(private readonly random: () => number, public fault: Fault = "none") {}

  /** Values at `seconds` after the start. `elapsed` is the time since the last call. */
  next(seconds: number, elapsed: number): MeterValues {
    const noise = (size: number) => (this.random() * 2 - 1) * size;
    const running = seconds % (RUN_SECONDS + REST_SECONDS) < RUN_SECONDS;
    // At rest, only the control cabinet uses power.
    const load = !running ? 0.06 : this.fault === "overload" ? 6.2 : 3.7;
    const powerFactor = running ? 0.86 + noise(0.01) : 0.95;
    const voltages = [0, 1, 2].map(() => (running ? 228 : 231) + noise(1.5));
    if (this.fault === "phase-loss") voltages[2] = 4 + noise(2); // a blown fuse; a motor can burn out this way

    const live = voltages.map((v) => v > 50);
    const powerKw = load * (1 + noise(0.02));
    const perPhase = (powerKw * 1000) / live.filter(Boolean).length;
    const currents = voltages.map((v, i) => (live[i] ? perPhase / (v * powerFactor) : 0));
    this.energyKwh += (powerKw * elapsed) / 3600;
    return {
      voltageL1: voltages[0]!, voltageL2: voltages[1]!, voltageL3: voltages[2]!,
      currentL1: currents[0]!, currentL2: currents[1]!, currentL3: currents[2]!,
      powerW: powerKw * 1000, powerFactor, energyKwh: this.energyKwh,
    };
  }
}
