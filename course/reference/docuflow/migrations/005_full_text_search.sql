-- 005_full_text_search.sql
-- Generated English tsvector column and GIN index for low-latency workspace search.

ALTER TABLE documents
  ADD COLUMN search_vector tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(extracted_text, ''))
  ) STORED;

CREATE INDEX idx_documents_search
  ON documents USING GIN (search_vector);
