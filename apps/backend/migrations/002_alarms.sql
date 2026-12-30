-- Starting values. Confirm them against the rules that apply to the real site.
CREATE TABLE alarm_limits (
  metric    text PRIMARY KEY CHECK (metric IN ('ph', 'tdsPpm', 'tempC')),
  low       double precision,
  high      double precision,
  deadband  double precision NOT NULL CHECK (deadband >= 0),  -- how far back inside the limit a value must go to end the alarm
  CHECK (low + deadband < high - deadband)
);
INSERT INTO alarm_limits (metric, low, high, deadband) VALUES
  ('ph', 6.5, 8.5, 0.1),
  ('tdsPpm', NULL, 1000, 20),
  ('tempC', NULL, 35, 0.5);

CREATE TABLE alarms (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  site           text NOT NULL,
  device_id      text NOT NULL,
  source         text NOT NULL CHECK (source IN ('ph', 'tdsPpm', 'tempC', 'connection')),
  type           text NOT NULL CHECK (type IN ('low', 'high', 'sensor_fault', 'offline')),
  opened_at      timestamptz NOT NULL DEFAULT now(),
  closed_at      timestamptz,       -- NULL while the alarm is active
  measured_at    timestamptz,       -- device time of the reading that opened it
  trigger_value  double precision,
  worst_value    double precision,
  FOREIGN KEY (site, device_id) REFERENCES devices
);
-- A problem that continues is one alarm, not a new alarm for every reading.
CREATE UNIQUE INDEX one_active_alarm ON alarms (site, device_id, source, type) WHERE closed_at IS NULL;
CREATE INDEX alarms_by_time ON alarms (site, opened_at DESC);

REVOKE INSERT, UPDATE, DELETE ON alarm_limits FROM aqua_app;
REVOKE DELETE ON alarms FROM aqua_app;
