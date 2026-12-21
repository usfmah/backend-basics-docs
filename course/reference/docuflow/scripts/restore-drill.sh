#!/usr/bin/env bash
set -euo pipefail

# Restores a DocuFlow backup into an ephemeral drill database, verifies schema and
# row counts, and always drops the temporary database on exit.

if [[ $# -lt 1 ]]; then
  echo "Usage: ADMIN_DATABASE_URL=postgres://... $0 <path-to-backup.dump>" >&2
  exit 1
fi

ARCHIVE_PATH="$1"
CHECKSUM_PATH="${ARCHIVE_PATH}.sha256"
: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL (pointing to maintenance db e.g. /postgres) must be set}"

if [[ ! -f "${ARCHIVE_PATH}" ]]; then
  echo "Backup archive not found: ${ARCHIVE_PATH}" >&2
  exit 1
fi

if [[ -f "${CHECKSUM_PATH}" ]]; then
  echo "Verifying SHA-256 checksum..."
  sha256sum --check "${CHECKSUM_PATH}"
else
  echo "Warning: checksum file ${CHECKSUM_PATH} not found; continuing with pg_restore verification." >&2
fi

DRILL_DB="docuflow_restore_drill_$(date -u +%Y%m%d%H%M%S)_$$"

cleanup() {
  echo "Dropping temporary restore drill database ${DRILL_DB}..."
  psql "${ADMIN_DATABASE_URL}" -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"${DRILL_DB}\" WITH (FORCE);" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Creating temporary drill database ${DRILL_DB}..."
psql "${ADMIN_DATABASE_URL}" -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"${DRILL_DB}\";" >/dev/null

# Replace the database segment of ADMIN_DATABASE_URL with DRILL_DB
DRILL_DB_URL="${ADMIN_DATABASE_URL%/*}/${DRILL_DB}"

echo "Restoring archive into ${DRILL_DB}..."
pg_restore \
  --dbname="${DRILL_DB_URL}" \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  "${ARCHIVE_PATH}"

echo "Running post-restore integrity assertions..."
psql "${DRILL_DB_URL}" -v ON_ERROR_STOP=1 <<'SQL'
SELECT 'migrations' AS entity, count(*) AS row_count FROM schema_migrations
UNION ALL
SELECT 'workspaces', count(*) FROM workspaces
UNION ALL
SELECT 'users', count(*) FROM users
UNION ALL
SELECT 'documents', count(*) FROM documents
UNION ALL
SELECT 'webhook_deliveries', count(*) FROM webhook_deliveries;
SQL

echo "Restore drill succeeded for ${ARCHIVE_PATH}."
