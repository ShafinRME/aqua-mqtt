import type { DeviceKind, EnergyMetrics, Metric, Status, Telemetry, WaterMetrics } from "@aqua/contracts";
import type { Pool, PoolClient } from "pg";
import { decideAlarms, type Limits, READINGS_TO_CONFIRM } from "./alarm-rules.ts";
import type { CommandRecord } from "./commands.ts";
import { transaction } from "./db.ts";

/** Each metric's column in the readings table. */
const WATER_COLUMNS: Record<keyof WaterMetrics, string> = { ph: "ph", tdsPpm: "tds_ppm", tempC: "temp_c" };
const ENERGY_COLUMNS: Record<keyof EnergyMetrics, string> = {
  voltageV: "voltage_v", currentA: "current_a", powerKw: "power_kw", powerFactor: "power_factor", energyKwh: "energy_kwh",
};
export const METRIC_COLUMNS: Record<DeviceKind, [Metric, string][]> = {
  water: Object.entries(WATER_COLUMNS) as [Metric, string][],
  energy: Object.entries(ENERGY_COLUMNS) as [Metric, string][],
};
export const selectMetrics = (kind: DeviceKind) => METRIC_COLUMNS[kind].map(([name, column]) => `${column} AS "${name}"`).join(", ");

export interface Alarm {
  id: number;
  deviceId: string;
  source: Metric | "connection";
  type: "low" | "high" | "sensor_fault" | "offline";
  openedAt: Date;
  closedAt: Date | null;
  measuredAt: Date | null;
  triggerValue: number | null;
  worstValue: number | null;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
}

export type LiveEvent =
  | { type: "reading"; data: Telemetry }
  | { type: "status"; data: Status }
  | { type: "alarm"; data: Alarm }
  | { type: "command"; data: CommandRecord };

export const ALARM_COLUMNS = `id, device_id AS "deviceId", source, type, opened_at AS "openedAt", closed_at AS "closedAt",
  measured_at AS "measuredAt", trigger_value AS "triggerValue", worst_value AS "worstValue",
  acknowledged_at AS "acknowledgedAt", acknowledged_by AS "acknowledgedBy"`;

/** Saves a reading and updates its alarms. Returns null if this reading was already saved. */
export function saveReading(db: Pool, site: string, r: Telemetry): Promise<LiveEvent[] | null> {
  return transaction(db, async (tx) => {
    const kind: DeviceKind = "ph" in r.metrics ? "water" : "energy";
    const values = r.metrics as Record<Metric, number | null>;
    const columns = METRIC_COLUMNS[kind];
    await tx.query("INSERT INTO devices (site, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [site, r.deviceId]);
    const inserted = await tx.query(
      `INSERT INTO readings (site, device_id, boot_id, seq, measured_at, ${columns.map(([, column]) => column).join(", ")})
       VALUES ($1, $2, $3, $4, $5, ${columns.map((_, i) => `$${i + 6}`).join(", ")}) ON CONFLICT DO NOTHING`,
      [site, r.deviceId, r.bootId, r.seq, r.ts, ...columns.map(([name]) => values[name])],
    );
    if (inserted.rowCount === 0) return null;
    await tx.query("UPDATE devices SET last_seen_at = now(), kind = $3 WHERE site = $1 AND device_id = $2", [site, r.deviceId, kind]);
    const alarms = await updateMetricAlarms(tx, site, r, kind, values);
    return [{ type: "reading", data: r }, ...asEvents(alarms)];
  });
}

async function updateMetricAlarms(
  tx: PoolClient, site: string, r: Telemetry, kind: DeviceKind, values: Record<Metric, number | null>,
): Promise<Alarm[]> {
  const { rows: recent } = await tx.query<Record<Metric, number | null> & { seq: string }>(
    `SELECT seq, ${selectMetrics(kind)} FROM readings
     WHERE site = $1 AND device_id = $2 AND boot_id = $3 ORDER BY seq DESC LIMIT $4`,
    [site, r.deviceId, r.bootId, READINGS_TO_CONFIRM],
  );
  // A late, older reading must not change the current alarms.
  if (Number(recent[0]?.seq) !== r.seq) return [];

  const { rows: limits } = await tx.query<Limits & { metric: Metric }>(
    "SELECT metric, low, high, deadband FROM alarm_limits WHERE metric = ANY($1)",
    [METRIC_COLUMNS[kind].map(([name]) => name)],
  );
  const { rows: active } = await tx.query<{ source: string; type: string }>(
    "SELECT source, type FROM alarms WHERE site = $1 AND device_id = $2 AND closed_at IS NULL",
    [site, r.deviceId],
  );

  const changed: Alarm[] = [];
  for (const limit of limits) {
    const { metric } = limit;
    const value = values[metric];
    const activeTypes = new Set(active.filter((a) => a.source === metric).map((a) => a.type));
    const { open, close } = decideAlarms(limit, recent.map((row) => row[metric]), activeTypes);
    for (const type of close) changed.push(...(await closeAlarm(tx, site, r.deviceId, metric, type)));
    if (value !== null && activeTypes.size > 0) {
      await tx.query(
        `UPDATE alarms SET worst_value = CASE type WHEN 'low' THEN least(worst_value, $4) ELSE greatest(worst_value, $4) END
         WHERE site = $1 AND device_id = $2 AND source = $3 AND closed_at IS NULL AND type IN ('low', 'high')`,
        [site, r.deviceId, metric, value],
      );
    }
    for (const type of open) changed.push(...(await openAlarm(tx, site, r.deviceId, metric, type, r.ts, value)));
  }
  return changed;
}

export function saveStatus(db: Pool, site: string, s: Status): Promise<LiveEvent[]> {
  return transaction(db, async (tx) => {
    const online = s.state === "online";
    // The broker repeats the retained status whenever we connect, so state_since
    // moves only when the state really changes.
    await tx.query(
      `INSERT INTO devices AS d (site, device_id, state, state_reason, state_since, firmware, boot_reason, pump_on, led_on)
       VALUES ($1, $2, $3, $4, now(), $5, $6, $7, $8)
       ON CONFLICT (site, device_id) DO UPDATE SET
         state = excluded.state,
         state_reason = excluded.state_reason,
         state_since = CASE WHEN d.state IS DISTINCT FROM excluded.state THEN now() ELSE d.state_since END,
         firmware = CASE WHEN $3 = 'online' THEN excluded.firmware ELSE d.firmware END,
         boot_reason = CASE WHEN $3 = 'online' THEN excluded.boot_reason ELSE d.boot_reason END,
         pump_on = CASE WHEN $3 = 'online' THEN excluded.pump_on ELSE d.pump_on END,
         led_on = CASE WHEN $3 = 'online' THEN excluded.led_on ELSE d.led_on END`,
      [
        site, s.deviceId, s.state, online ? null : s.reason, online ? s.firmware : null, online ? (s.bootReason ?? null) : null,
        online ? (s.outputs?.pump ?? null) : null, online ? (s.outputs?.led ?? null) : null,
      ],
    );
    // Losing the connection starts an alarm later, in openOfflineAlarms. A planned shutdown never does.
    const lost = s.state === "offline" && s.reason === "connection_lost";
    const changed = lost ? [] : await closeAlarm(tx, site, s.deviceId, "connection", "offline");
    return [{ type: "status", data: s }, ...asEvents(changed)];
  });
}

/** Starts an alarm for devices that lost their connection and did not return in time. */
export async function openOfflineAlarms(db: Pool, site: string, delayMs: number): Promise<LiveEvent[]> {
  const { rows } = await db.query<Alarm>(
    `INSERT INTO alarms (site, device_id, source, type)
     SELECT site, device_id, 'connection', 'offline' FROM devices
     WHERE site = $1 AND state = 'offline' AND state_reason = 'connection_lost'
       AND state_since <= now() - make_interval(secs => $2)
     ON CONFLICT DO NOTHING RETURNING ${ALARM_COLUMNS}`,
    [site, delayMs / 1000],
  );
  return asEvents(rows);
}

/** An operator has seen the alarm. Returns null if there is no such alarm. */
export async function acknowledgeAlarm(db: Pool, site: string, id: number, username: string): Promise<Alarm | null> {
  // The first name is kept if two operators press the button.
  const { rows } = await db.query<Alarm>(
    `UPDATE alarms SET acknowledged_at = coalesce(acknowledged_at, now()), acknowledged_by = coalesce(acknowledged_by, $3)
     WHERE site = $1 AND id = $2 RETURNING ${ALARM_COLUMNS}`,
    [site, id, username],
  );
  return rows[0] ?? null;
}

const asEvents = (alarms: Alarm[]) => alarms.map((data) => ({ type: "alarm" as const, data }));

async function openAlarm(
  tx: PoolClient,
  site: string,
  deviceId: string,
  source: Alarm["source"],
  type: Alarm["type"],
  measuredAt: string | null,
  value: number | null,
): Promise<Alarm[]> {
  const { rows } = await tx.query<Alarm>(
    `INSERT INTO alarms (site, device_id, source, type, measured_at, trigger_value, worst_value)
     VALUES ($1, $2, $3, $4, $5, $6, $6) ON CONFLICT DO NOTHING RETURNING ${ALARM_COLUMNS}`,
    [site, deviceId, source, type, measuredAt, value],
  );
  return rows;
}

async function closeAlarm(
  tx: PoolClient,
  site: string,
  deviceId: string,
  source: Alarm["source"],
  type: Alarm["type"],
): Promise<Alarm[]> {
  const { rows } = await tx.query<Alarm>(
    `UPDATE alarms SET closed_at = now()
     WHERE site = $1 AND device_id = $2 AND source = $3 AND type = $4 AND closed_at IS NULL RETURNING ${ALARM_COLUMNS}`,
    [site, deviceId, source, type],
  );
  return rows;
}
