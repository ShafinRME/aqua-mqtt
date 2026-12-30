CREATE TABLE devices (
  site          text NOT NULL,
  device_id     text NOT NULL,
  state         text CHECK (state IN ('online', 'offline')),  -- NULL until the first status message
  state_reason  text,                                         -- why it is offline
  state_since   timestamptz,
  firmware      text,
  boot_reason   text,
  last_seen_at  timestamptz,                                  -- when the last new reading was saved
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (site, device_id)
);

CREATE TABLE readings (
  site         text NOT NULL,
  device_id    text NOT NULL,
  boot_id      text NOT NULL,
  seq          bigint NOT NULL CHECK (seq >= 0),
  measured_at  timestamptz NOT NULL,                -- device clock
  received_at  timestamptz NOT NULL DEFAULT now(),  -- database clock
  ph           double precision CHECK (ph BETWEEN 0 AND 14),
  tds_ppm      double precision CHECK (tds_ppm BETWEEN 0 AND 10000),
  temp_c       double precision CHECK (temp_c BETWEEN -20 AND 100),
  -- This key is what blocks duplicates.
  PRIMARY KEY (site, device_id, boot_id, seq),
  FOREIGN KEY (site, device_id) REFERENCES devices
);

CREATE INDEX readings_by_time ON readings (site, device_id, measured_at DESC);

-- The backend can add readings but never change or delete them.
REVOKE UPDATE, DELETE ON readings FROM aqua_app;
