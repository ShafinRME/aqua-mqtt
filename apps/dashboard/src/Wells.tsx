import type { Alarm, Device, Limit } from "./api.ts";
import { AlarmTag } from "./AlarmTag.tsx";
import { duration, type MetricInfo, METRICS } from "./metrics.ts";

const ALARM_WORDS = { low: "Too low", high: "Too high", sensor_fault: "Sensor fault", offline: "Offline" };

/** A value on a small scale, so an operator sees "normal or not" without reading the number. */
function Gauge({ metric, value, limit, alarms }: {
  metric: MetricInfo; value: number | null; limit: Limit | undefined; alarms: Alarm[];
}) {
  const [from, to] = metric.scale;
  const place = (v: number) => (Math.min(1, Math.max(0, (v - from) / (to - from))) * 100);
  const low = place(limit?.low ?? from);
  const high = place(limit?.high ?? to);
  return (
    <div className={alarms.length > 0 ? "gauge in-alarm" : "gauge"}>
      <div className="gauge-name">{metric.name}</div>
      <div className="gauge-value">
        {value === null ? "No value" : value.toFixed(metric.digits)}
        {value !== null && metric.unit && <span className="unit"> {metric.unit}</span>}
      </div>
      <div className="scale-box">
        <svg className="scale" viewBox="0 0 100 14" preserveAspectRatio="none" aria-hidden="true">
          <rect className="scale-all" x="0" y="8" width="100" height="6" />
          <rect className="scale-normal" x={low} y="8" width={high - low} height="6" />
        </svg>
        {value !== null && <span className="pointer" style={{ left: `${place(value)}%` }} />}
      </div>
      <div className="gauge-alarm">{alarms.map((a) => <AlarmTag key={a.id} text={ALARM_WORDS[a.type]} />)}</div>
    </div>
  );
}

/** One row for each device: a well or an energy meter. */
export function DeviceList({ devices, alarms, limits, selected, now, onSelect }: {
  devices: Device[]; alarms: Alarm[]; limits: Limit[]; selected: string | undefined; now: number; onSelect: (id: string) => void;
}) {
  return (
    <ul className="wells">
      {devices.map((device) => {
        const own = alarms.filter((a) => a.deviceId === device.deviceId);
        const offline = device.state === "offline";
        const lost = own.some((a) => a.source === "connection");
        return (
          <li key={device.deviceId} className={device.deviceId === selected ? "well selected" : "well"}>
            <button type="button" className="well-name" aria-pressed={device.deviceId === selected} onClick={() => onSelect(device.deviceId)}>
              <strong>{device.deviceId}</strong>
              {lost ? <AlarmTag text="Connection lost" />
                : device.silent ? <AlarmTag text="Connected, but not sending" />
                : <span>{offline ? "Switched off" : device.state === "online" ? "Online" : "State unknown"}</span>}
              <span className="age">{device.lastSeenAt ? `Last reading ${duration(now - Date.parse(device.lastSeenAt))} ago` : "No readings yet"}</span>
            </button>
            <div className={offline || device.silent ? "gauges old" : "gauges"}>
              {METRICS[device.kind ?? "water"].map((metric) => (
                <Gauge
                  key={metric.key}
                  metric={metric}
                  value={device.latestReading?.[metric.key] ?? null}
                  limit={limits.find((l) => l.metric === metric.key)}
                  alarms={own.filter((a) => a.source === metric.key)}
                />
              ))}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
