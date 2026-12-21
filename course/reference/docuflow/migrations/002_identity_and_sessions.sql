-- 002_identity_and_sessions.sql
-- Users, workspace role-based memberships, and SHA-256 digested bearer sessions.

CREATE TABLE users (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  email text NOT NULL CHECK (length(btrim(email)) BETWEEN 3 AND 254),
  password_salt text NOT NULL CHECK (length(password_salt) >= 32),
  password_hash bytea NOT NULL CHECK (octet_length(password_hash) = 64),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_users_lower_email
  ON users (lower(email));

CREATE TABLE memberships (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('reader', 'writer', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, workspace_id)
);

CREATE INDEX idx_memberships_workspace
  ON memberships (workspace_id, role);

CREATE TABLE sessions (
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_sessions_user_id
  ON sessions (user_id);

CREATE INDEX idx_sessions_expires_at
  ON sessions (expires_at);
