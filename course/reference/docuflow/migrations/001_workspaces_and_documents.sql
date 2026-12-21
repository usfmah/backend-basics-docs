-- 001_workspaces_and_documents.sql
-- Multi-tenant workspaces and core document metadata table.

CREATE TABLE workspaces (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  quota_bytes bigint NOT NULL DEFAULT 104857600 CHECK (quota_bytes > 0),
  used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  mime_type text NOT NULL DEFAULT 'text/plain',
  status text NOT NULL DEFAULT 'PENDING_UPLOAD'
    CHECK (status IN ('PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Enforce unique document titles per workspace (case-insensitive).
CREATE UNIQUE INDEX idx_documents_workspace_lower_title
  ON documents (workspace_id, lower(title));

-- Support stable, index-backed workspace feed pagination.
CREATE INDEX idx_documents_workspace_feed
  ON documents (workspace_id, updated_at DESC, id);
