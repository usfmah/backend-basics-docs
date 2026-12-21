-- 006_webhook_outbox.sql
-- Workspace webhook endpoints, transactional outbox deliveries, and terminal status trigger.

CREATE TABLE webhook_endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url text NOT NULL CHECK (url ~ '^https://'),
  signing_secret text NOT NULL CHECK (length(signing_secret) >= 32),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_webhook_endpoints_workspace_active
  ON webhook_endpoints (workspace_id)
  WHERE active = true;

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('document.indexed', 'document.failed')),
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_run_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_status integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_webhook_deliveries_runnable
  ON webhook_deliveries (next_run_at, id)
  WHERE delivered_at IS NULL;

CREATE INDEX idx_webhook_deliveries_workspace_document
  ON webhook_deliveries (workspace_id, document_id);

CREATE OR REPLACE FUNCTION enqueue_document_terminal_outbox()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_event_type text;
BEGIN
  v_event_type := CASE
    WHEN NEW.status = 'INDEXED' THEN 'document.indexed'
    ELSE 'document.failed'
  END;

  INSERT INTO webhook_deliveries (
    workspace_id,
    document_id,
    event_type,
    payload
  )
  VALUES (
    NEW.workspace_id,
    NEW.id,
    v_event_type,
    jsonb_build_object(
      'eventType', v_event_type,
      'workspaceId', NEW.workspace_id,
      'documentId', NEW.id,
      'title', NEW.title,
      'status', NEW.status,
      'pageCount', NEW.page_count,
      'lastError', NEW.last_error,
      'occurredAt', now()
    )
  );

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_document_terminal_outbox
  AFTER UPDATE OF status ON documents
  FOR EACH ROW
  WHEN (NEW.status IN ('INDEXED', 'FAILED') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION enqueue_document_terminal_outbox();
