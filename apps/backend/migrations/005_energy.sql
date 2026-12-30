-- Energy meters are devices too, so they share readings, alarms and duplicate protection.
ALTER TABLE devices ADD COLUMN kind text CHECK (kind IN ('water', 'energy'));  -- NULL until the first reading
UPDATE devices SET kind = 'water' WHERE last_seen_at IS NOT NULL;

ALTER TABLE readings
  ADD COLUMN voltage_v     double precision CHECK (voltage_v BETWEEN 0 AND 1000),       -- lowest phase
  ADD COLUMN current_a     double precision CHECK (current_a BETWEEN 0 AND 10000),      -- highest phase
  ADD COLUMN power_kw      double precision CHECK (power_kw BETWEEN -10000 AND 10000),  -- negative: power is sent back
  ADD COLUMN power_factor  double precision CHECK (power_factor BETWEEN -1 AND 1),
  ADD COLUMN energy_kwh    double precision CHECK (energy_kwh >= 0);                    -- the meter's counter

ALTER TABLE alarm_limits DROP CONSTRAINT alarm_limits_metric_check;
ALTER TABLE alarm_limits ADD CONSTRAINT alarm_limits_metric_check
  CHECK (metric IN ('ph', 'tdsPpm', 'tempC', 'voltageV', 'currentA', 'powerKw', 'powerFactor', 'energyKwh'));
ALTER TABLE alarms DROP CONSTRAINT alarms_source_check;
ALTER TABLE alarms ADD CONSTRAINT alarms_source_check
  CHECK (source IN ('ph', 'tdsPpm', 'tempC', 'voltageV', 'currentA', 'powerKw', 'powerFactor', 'energyKwh', 'connection'));

-- Starting values: 230 V plus or minus 10 %, and a 3.7 kW pump. Confirm them for the real site.
INSERT INTO alarm_limits (metric, low, high, deadband) VALUES
  ('voltageV', 207, 253, 3),
  ('powerKw', NULL, 5, 0.2);
