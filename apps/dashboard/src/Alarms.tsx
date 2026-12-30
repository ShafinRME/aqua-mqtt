import { useEffect, useState } from "react";
import { type Alarm, api, type ApiError, type Session } from "./api.ts";
import { AlarmTag } from "./AlarmTag.tsx";
import { dateTime, duration, ALL_METRICS } from "./metrics.ts";

function describe(alarm: Alarm): string {
  if (alarm.source === "connection") return "Connection lost";
  const name = ALL_METRICS.find((m) => m.key === alarm.source)?.name ?? alarm.source;
  return { low: `${name} too low`, high: `${name} too high`, sensor_fault: `${name} sensor fault`, offline: "Connection lost" }[alarm.type];
}
function worst(alarm: Alarm): string {
  const metric = ALL_METRICS.find((m) => m.key === alarm.source);
  if (!metric || alarm.worstValue === null) return "";
  return `Worst value ${alarm.worstValue.toFixed(metric.digits)}${metric.unit && ` ${metric.unit}`}`;
}

export function Alarms({ session, active, now, onChanged, onError }: {
  session: Session; active: Alarm[]; now: number; onChanged: () => void; onError: (e: ApiError) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [history, setHistory] = useState<Alarm[]>();
  const [busy, setBusy] = useState<number>();

  // `active` is a new list after every change, so the history follows it.
  useEffect(() => {
    if (!showAll) return;
    let current = true;
    api.alarmHistory().then((list) => { if (current) setHistory(list); }, onError);
    return () => { current = false; };
  }, [showAll, active, onError]);

  const acknowledge = async (id: number) => {
    setBusy(id);
    await api.acknowledge(id).then(onChanged, onError);
    setBusy(undefined);
  };
  const list = showAll ? history : active;

  return (
    <section aria-labelledby="alarms-title">
      <div className="section-head">
        <h2 id="alarms-title">Alarms</h2>
        <div className="choices" role="group" aria-label="Which alarms">
          <button type="button" aria-pressed={!showAll} onClick={() => setShowAll(false)}>Active</button>
          <button type="button" aria-pressed={showAll} onClick={() => setShowAll(true)}>Last 100</button>
        </div>
      </div>
      {list?.length === 0 && <p className="empty">{showAll ? "There have been no alarms." : "No active alarms. All values are inside their limits."}</p>}
      {list && list.length > 0 && (
        <ul className="alarms">
          {list.map((alarm) => (
            <li key={alarm.id} className={alarm.closedAt ? "ended" : ""}>
              <div className="alarm-what">
                {alarm.closedAt ? <strong>{describe(alarm)}</strong> : <AlarmTag text={describe(alarm)} />}
                <span>{alarm.deviceId}</span>
              </div>
              <div>
                <div>Started {dateTime(alarm.openedAt, now)}</div>
                <div className="quiet">
                  {alarm.closedAt
                    ? `Ended after ${duration(Date.parse(alarm.closedAt) - Date.parse(alarm.openedAt))}`
                    : `Active for ${duration(now - Date.parse(alarm.openedAt))}`}
                </div>
              </div>
              <div className="quiet">{worst(alarm)}</div>
              <div className="alarm-seen">
                {alarm.acknowledgedAt
                  ? <span className="quiet">Acknowledged by {alarm.acknowledgedBy}, {dateTime(alarm.acknowledgedAt, now)}</span>
                  : !alarm.closedAt && session.role === "operator" && (
                    <button type="button" disabled={busy === alarm.id} onClick={() => void acknowledge(alarm.id)}>Acknowledge</button>
                  )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
