import type { Output } from "@aqua/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, type ApiError, type CommandRecord, type Device, type Health, type Session } from "./api.ts";
import { dateTime, duration } from "./metrics.ts";

const REFRESH_MS = 5000;
const BOOT_REASONS: Record<string, string> = {
  power_on: "Power switched on",
  software: "Restarted by its program",
  crash: "Program crashed",
  watchdog: "Program froze (watchdog)",
  brownout: "Supply voltage too low",
  other: "Unknown reason",
};
const RESULTS: Record<CommandRecord["result"], string> = {
  waiting: "waiting for the device",
  done: "done",
  rejected: "refused by the device",
  not_sent: "not sent",
  no_answer: "no answer from the device",
};
const describe = ({ target, on }: Pick<CommandRecord, "target" | "on">) =>
  target === "pump" ? (on ? "Start pump" : "Stop pump") : on ? "Switch LED on" : "Switch LED off";

/** `changes` goes up when the device sends something new, so the lists are loaded again at once. */
export function DevicePanel({ device, session, changes, now, onError }: {
  device: Device; session: Session; changes: number; now: number; onError: (e: ApiError) => void;
}) {
  const { deviceId } = device;
  const [health, setHealth] = useState<Health>();
  const [commands, setCommands] = useState<CommandRecord[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState("");

  const load = useCallback(async () => {
    try {
      const [h, c] = await Promise.all([api.health(deviceId), api.commands(deviceId)]);
      setHealth(h);
      setCommands(c);
    } catch (e) {
      onError(e as ApiError);
    }
  }, [deviceId, onError]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, changes]);

  const send = async (target: Output, on: boolean) => {
    setConfirming(false);
    setProblem("");
    try {
      await api.command(deviceId, target, on);
      await load();
    } catch (e) {
      if ((e as ApiError).status === 401) onError(e as ApiError);
      else setProblem((e as ApiError).message);
    }
  };

  const online = device.state === "online";
  const waiting = (target: Output) => commands.some((c) => c.target === target && c.result === "waiting");
  const output = (on: boolean | null, words: [string, string]) => (!online || on === null ? "Unknown" : on ? words[0] : words[1]);
  const canSwitch = session.role === "operator" && online;

  const show = (value: number | null | undefined, digits: number, unit: string) =>
    value == null ? "No value" : `${value.toLocaleString("en", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${unit}`;

  return (
    <div className="device">
      {device.kind === "energy" ? (
        <section aria-labelledby="energy-title">
          <h3 id="energy-title">Energy</h3>
          <dl>
            <dt>Used in the last 24 hours</dt>
            <dd>{health ? show(health.energyUsedKwh, 2, "kWh") : ""}</dd>
            <dt>Meter counter</dt>
            <dd>{show(device.latestReading?.energyKwh, 2, "kWh")}</dd>
            <dt>Current, highest phase</dt>
            <dd>{show(device.latestReading?.currentA, 1, "A")}</dd>
          </dl>
          <p className="note">The gateway reads this meter over Modbus TCP. It cannot change anything in the meter.</p>
        </section>
      ) : <section aria-labelledby="control-title">
        <h3 id="control-title">Control</h3>
        <div className="control">
          <span>Pump</span>
          <strong>{output(device.pumpOn, ["Running", "Stopped"])}</strong>
          {canSwitch && device.pumpOn !== null && (confirming && !device.pumpOn ? (
            <span className="confirm">
              <button type="button" className="main" autoFocus onClick={() => void send("pump", true)}>Confirm start</button>
              <button type="button" onClick={() => setConfirming(false)}>Cancel</button>
            </span>
          ) : (
            <button type="button" disabled={waiting("pump")} onClick={() => (device.pumpOn ? void send("pump", false) : setConfirming(true))}>
              {waiting("pump") ? "Waiting…" : device.pumpOn ? "Stop pump" : "Start pump"}
            </button>
          ))}
        </div>
        <div className="control">
          <span>LED</span>
          <strong>{output(device.ledOn, ["On", "Off"])}</strong>
          {canSwitch && device.ledOn !== null && (
            <button type="button" disabled={waiting("led")} onClick={() => void send("led", !device.ledOn)}>
              {waiting("led") ? "Waiting…" : device.ledOn ? "Switch off" : "Switch on"}
            </button>
          )}
        </div>
        <p className="form-error" role="alert">{problem}</p>
        {!online && <p className="quiet">The device is offline, so it cannot be switched. A pump stops by itself after 60 seconds without a connection.</p>}
        {online && device.pumpOn === null && <p className="quiet">This device's firmware does not support commands yet.</p>}
        {online && session.role === "viewer" && <p className="quiet">Only operators can switch the pump and LED.</p>}
        {commands.length > 0 && (
          <ul className="log" aria-label="Last commands">
            {commands.map((c) => (
              <li key={c.id}>
                <span>{describe(c)}: {RESULTS[c.result]}</span>
                <span className="quiet">{c.sentBy}, {dateTime(c.sentAt, now)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>}
      <section aria-labelledby="health-title">
        <h3 id="health-title">Device health</h3>
        <dl>
          <dt>{online ? "Online for" : "Offline for"}</dt>
          <dd>{device.stateSince ? duration(now - Date.parse(device.stateSince)) : "Unknown"}</dd>
          <dt>Last start</dt>
          <dd>{device.bootReason ? BOOT_REASONS[device.bootReason] : "Not reported"}</dd>
          <dt>{device.kind === "energy" ? "Gateway version" : "Firmware"}</dt>
          <dd>{device.firmware ?? "Unknown"}</dd>
        </dl>
        <h4>Last 24 hours</h4>
        {health && (
          <dl>
            <dt>Readings received</dt>
            <dd>{health.received.toLocaleString("en")}</dd>
            <dt>Readings missing</dt>
            <dd>{health.missing.toLocaleString("en")}</dd>
            <dt>Starts</dt>
            <dd>{health.starts}</dd>
            <dt>Connection losses over 30 s</dt>
            <dd>{health.connectionLosses}</dd>
          </dl>
        )}
      </section>
    </div>
  );
}
