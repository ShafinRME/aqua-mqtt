CREATE TABLE users (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username       text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9._-]{1,39}$'),
  password_hash  text NOT NULL,
  role           text NOT NULL CHECK (role IN ('viewer', 'operator')),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  -- Only a hash is stored, so a copy of this table cannot be used to log in.
  token_hash  bytea PRIMARY KEY,
  user_id     integer NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_by_user ON sessions (user_id);

-- The backend can check users but not create them or change their role.
REVOKE INSERT, UPDATE, DELETE ON users FROM aqua_app;
REVOKE UPDATE ON sessions FROM aqua_app;
