-- What the device itself reports as switched on; NULL if it never said.
ALTER TABLE devices ADD COLUMN pump_on boolean, ADD COLUMN led_on boolean;

-- An operator confirms having seen an alarm. The alarm still ends only when the problem ends.
ALTER TABLE alarms ADD COLUMN acknowledged_at timestamptz, ADD COLUMN acknowledged_by text;

-- Every command stays here, so it is always clear who switched what.
CREATE TABLE commands (
  id           text PRIMARY KEY,
  site         text NOT NULL,
  device_id    text NOT NULL,
  target       text NOT NULL CHECK (target IN ('pump', 'led')),
  turn_on      boolean NOT NULL,
  sent_by      text NOT NULL,
  sent_at      timestamptz NOT NULL DEFAULT now(),
  result       text CHECK (result IN ('done', 'rejected', 'not_sent')),  -- NULL until the device answers
  answered_at  timestamptz,
  FOREIGN KEY (site, device_id) REFERENCES devices
);
CREATE INDEX commands_by_device ON commands (site, device_id, sent_at DESC);
REVOKE DELETE ON commands FROM aqua_app;
