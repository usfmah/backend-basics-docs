-- 004_processing_pipeline.sql
-- Asynchronous ingestion queue columns, lease tracking, and dead-letter table.

ALTER TABLE documents
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_run_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN lease_expires_at timestamptz,
  ADD COLUMN extracted_text text,
  ADD COLUMN page_count integer CHECK (page_count >= 0),
  ADD COLUMN last_error text;

-- Partial index keeps worker polling (FOR UPDATE SKIP LOCKED) fast even with millions of indexed rows.
CREATE INDEX idx_documents_runnable
  ON documents (next_run_at, id)
  WHERE status IN ('QUEUED', 'PROCESSING');

CREATE TABLE dead_letter_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  attempts integer NOT NULL CHECK (attempts >= 1),
  last_error text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  failed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_dead_letter_jobs_workspace
  ON dead_letter_jobs (workspace_id, failed_at DESC);
