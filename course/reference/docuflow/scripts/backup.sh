#!/usr/bin/env bash
set -euo pipefail

# Creates a compressed custom-format PostgreSQL backup, verifies archive integrity,
# writes a SHA-256 checksum sidecar, and prunes backups older than RETENTION_DAYS.

: "${DATABASE_URL:?DATABASE_URL must be set}"

BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE_PATH="${BACKUP_DIR}/docuflow_${TIMESTAMP}.dump"
CHECKSUM_PATH="${ARCHIVE_PATH}.sha256"

mkdir -p "${BACKUP_DIR}"
umask 077

echo "Starting logical backup to ${ARCHIVE_PATH}..."
pg_dump \
  --format=custom \
  --compress=6 \
  --no-owner \
  --no-privileges \
  --file="${ARCHIVE_PATH}" \
  "${DATABASE_URL}"

echo "Verifying archive readability with pg_restore --list..."
pg_restore --list "${ARCHIVE_PATH}" >/dev/null

sha256sum "${ARCHIVE_PATH}" > "${CHECKSUM_PATH}"
echo "Backup verified and checksum written to ${CHECKSUM_PATH}."

find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'docuflow_*.dump*' -mtime "+${RETENTION_DAYS}" -delete
echo "Backup complete: ${ARCHIVE_PATH}"
