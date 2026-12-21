-- 003_document_storage.sql
-- Object storage metadata, SHA-256 integrity digest, and strict MIME/size constraints.

ALTER TABLE documents
  ADD COLUMN object_key text,
  ADD COLUMN byte_size integer,
  ADD COLUMN content_sha256 text,
  ADD COLUMN uploaded_at timestamptz,
  ADD CONSTRAINT chk_documents_mime_type
    CHECK (mime_type IN ('application/pdf', 'text/plain')),
  ADD CONSTRAINT chk_documents_byte_size
    CHECK (byte_size BETWEEN 1 AND 10485760),
  ADD CONSTRAINT chk_documents_content_sha256
    CHECK (content_sha256 IS NULL OR content_sha256 ~ '^[a-f0-9]{64}$');

CREATE UNIQUE INDEX idx_documents_object_key
  ON documents (object_key)
  WHERE object_key IS NOT NULL;
