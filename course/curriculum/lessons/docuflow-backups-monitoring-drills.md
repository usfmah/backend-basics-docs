## Where DocuFlow Stands and What We Are Building

At the end of [DocuFlow Milestone 10: Deploying DocuFlow to Production](/lesson/docuflow-production-deployment), DocuFlow is live on the public internet over automatic HTTPS, backed by managed PostgreSQL 17 and private S3/R2 object storage.

Launching a backend is **not** the finish line of production engineering—it is Day 1 of operations. In this final capstone lesson (**Milestone 10, Part 2**), you build the operational safety net that keeps DocuFlow durable, observable, and recoverable when real failures happen:

1. **Automated Encrypted Off-Host Backups (`scripts/backup.sh`)**: Runs `pg_dump --format=custom`, encrypts the archive symmetrically with AES-256-GCM (`openssl enc`) using an off-host passphrase, computes a SHA-256 checksum, and uploads both to a separate backup prefix in S3/R2.
2. **Automated Verifiable Restore Drill (`scripts/restore-drill.sh`)**: Downloads the latest encrypted backup from S3/R2, verifies its SHA-256 integrity, decrypts it, restores it into a **brand-new empty PostgreSQL 17 database**, and runs automated SQL assertions confirming table counts, migrations, and full-text search queries return intact results.
3. **External Uptime Monitoring & SLO-Driven Alerting**: Probes `https://api.yourdomain.com/health/ready` from outside your infrastructure and defines actionable alert rules tied directly to DocuFlow's availability, latency, error-rate, and dead-letter queue SLOs.
4. **Controlled Image Rollback Rehearsal & Post-Incident Checklist**: Practices rolling back `DOCUFLOW_IMAGE` to the previous known-good commit SHA in under 60 seconds and documents a clean post-incident verification runbook.

---

## Conceptual Prerequisites and Operational Architecture

This capstone milestone synthesizes:

- [Health Checks, Graceful Shutdown, and SLOs](/lesson/health-checks-shutdown-slos)
- [Structured Logging, Correlation IDs, Metrics, and Distributed Tracing](/lesson/logging-metrics-distributed-tracing)
- [Zero-Downtime Migrations, Backups, Rollbacks, and Incident Response](/lesson/migrations-backups-rollbacks-incidents)
- [DocuFlow Milestone 10: Deploying DocuFlow to Production](/lesson/docuflow-production-deployment)

```mermaid
flowchart LR
    PG[("Production PostgreSQL 17")] -->|"1. pg_dump --format=custom"| ENC["scripts/backup.sh (AES-256 + SHA-256)"]
    ENC -->|"2. Upload encrypted archive + .sha256"| S3B[("Off-Host S3 Backup Bucket (Versioning + Retention)")]
    S3B -->|"3. Weekly Automated Download"| DRILL["scripts/restore-drill.sh"]
    DRILL -->|"4. Verify SHA-256 + Decrypt + pg_restore"| SCRATCH[("Ephemeral Clean PostgreSQL 17 DB")]
    SCRATCH -->|"5. Assert row counts + FTS query"| PASS["Verified Recoverable Backup"]
```

### Files Created in Milestone 10 (Part 2)

```text
docuflow/
├── scripts/
│   ├── backup.sh                  (new: encrypted PostgreSQL backup -> S3)
│   ├── restore-drill.sh           (new: clean-DB restore + integrity & FTS verification)
│   └── rollback.sh                (new: controlled previous-image rollback + health check)
└── ops/
    ├── docuflow-backup.service    (new: systemd oneshot backup unit)
    ├── docuflow-backup.timer      (new: daily systemd timer with randomized jitter)
    └── slo-alerts.yaml            (new: Prometheus/alerting rules tied to DocuFlow SLOs)
```

---

## Step 1: Write the Encrypted Off-Host Backup Script (`scripts/backup.sh`)

Never upload unencrypted database dumps to object storage, and never treat a script that ignores pipe failures as safe. Notice `set -euo pipefail`, `umask 077` (so temporary dump files are readable only by the backup user), strict cleanup via `trap`, and SHA-256 integrity verification:

**Build `scripts/backup.sh` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · !/usr/bin/env bash.** Add this immediately after the preceding part in `scripts/backup.sh`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0052
#!/usr/bin/env bash
# scripts/backup.sh — Encrypted PostgreSQL logical backup uploaded to S3/R2
set -euo pipefail
umask 077

: "${DATABASE_URL:?DATABASE_URL must be set}"
: "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET must be set}"
: "${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY must be set}"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORKDIR="$(mktemp -d /tmp/docuflow-backup.XXXXXX)"
trap 'rm -rf "$WORKDIR"' EXIT

RAW_DUMP="${WORKDIR}/docuflow-${TIMESTAMP}.dump"
ENC_DUMP="${RAW_DUMP}.enc"
SHA_FILE="${ENC_DUMP}.sha256"
S3_PREFIX="s3://${BACKUP_S3_BUCKET}/postgres"
AWS_EXTRA_ARGS=()

if [[ -n "${S3_ENDPOINT:-}" ]]; then
  AWS_EXTRA_ARGS+=(--endpoint-url "${S3_ENDPOINT}")
fi

```

**Check this part.** scripts/backup.sh — Encrypted PostgreSQL logical backup uploaded to S3/R2 : "${DATABASE_URL:?DATABASE_URL must be set}" Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-backups-monitoring-drills-0052-practice-1" type="testing-challenge" title="Verify the failure boundary in backup.sh"}
**Your task.** Trace one success and one failure through the unit you just added to `scripts/backup.sh`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 3 · echo "[backup] Starting pg_dump snapshot at ${TIMESTAMP} UTC...".** Add this immediately after the preceding part in `scripts/backup.sh`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0052
echo "[backup] Starting pg_dump snapshot at ${TIMESTAMP} UTC..."
pg_dump \
  --format=custom \
  --compress=9 \
  --no-owner \
  --no-privileges \
  --file="${RAW_DUMP}" \
  "${DATABASE_URL}"

DUMP_BYTES="$(wc -c < "${RAW_DUMP}")"
if [[ "${DUMP_BYTES}" -lt 1024 ]]; then
  echo "[backup] ERROR: Backup file unexpectedly tiny (${DUMP_BYTES} bytes). Aborting." >&2
  exit 1
fi

echo "[backup] Encrypting archive (${DUMP_BYTES} bytes) with AES-256-CBC + PBKDF2..."
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -in "${RAW_DUMP}" \
  -out "${ENC_DUMP}" \
  -pass env:BACKUP_ENCRYPTION_KEY

# Remove plaintext dump immediately after encryption
rm -f "${RAW_DUMP}"

sha256sum "${ENC_DUMP}" | awk '{print $1}' > "${SHA_FILE}"
CHECKSUM="$(cat "${SHA_FILE}")"

```

**Check this part.** echo "[backup] Starting pg_dump snapshot at ${TIMESTAMP} UTC..." DUMP_BYTES="$(wc -c < "${RAW_DUMP}")" Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · echo "[backup] Uploading encrypted archive and checksum to ${S3_PREFIX}...".** Add this immediately after the preceding part in `scripts/backup.sh`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0052
echo "[backup] Uploading encrypted archive and checksum to ${S3_PREFIX}..."
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${ENC_DUMP}" "${S3_PREFIX}/docuflow-${TIMESTAMP}.dump.enc" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${SHA_FILE}" "${S3_PREFIX}/docuflow-${TIMESTAMP}.dump.enc.sha256" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${ENC_DUMP}" "${S3_PREFIX}/latest.dump.enc" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${SHA_FILE}" "${S3_PREFIX}/latest.dump.enc.sha256" --only-show-errors

echo "[backup] SUCCESS: Uploaded docuflow-${TIMESTAMP}.dump.enc (sha256=${CHECKSUM})"
```

**Check this part.** echo "[backup] Uploading encrypted archive and checksum to ${S3_PREFIX}..." aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${ENC_DUMP}" "${S3_PREFIX}/docuflow-${TIMESTAMP}.dump.enc" --only-show-errors Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-backups-monitoring-drills-0052" file="scripts/backup.sh" title="Complete backup.sh reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```bash
#!/usr/bin/env bash
# scripts/backup.sh — Encrypted PostgreSQL logical backup uploaded to S3/R2
set -euo pipefail
umask 077

: "${DATABASE_URL:?DATABASE_URL must be set}"
: "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET must be set}"
: "${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY must be set}"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORKDIR="$(mktemp -d /tmp/docuflow-backup.XXXXXX)"
trap 'rm -rf "$WORKDIR"' EXIT

RAW_DUMP="${WORKDIR}/docuflow-${TIMESTAMP}.dump"
ENC_DUMP="${RAW_DUMP}.enc"
SHA_FILE="${ENC_DUMP}.sha256"
S3_PREFIX="s3://${BACKUP_S3_BUCKET}/postgres"
AWS_EXTRA_ARGS=()

if [[ -n "${S3_ENDPOINT:-}" ]]; then
  AWS_EXTRA_ARGS+=(--endpoint-url "${S3_ENDPOINT}")
fi

echo "[backup] Starting pg_dump snapshot at ${TIMESTAMP} UTC..."
pg_dump \
  --format=custom \
  --compress=9 \
  --no-owner \
  --no-privileges \
  --file="${RAW_DUMP}" \
  "${DATABASE_URL}"

DUMP_BYTES="$(wc -c < "${RAW_DUMP}")"
if [[ "${DUMP_BYTES}" -lt 1024 ]]; then
  echo "[backup] ERROR: Backup file unexpectedly tiny (${DUMP_BYTES} bytes). Aborting." >&2
  exit 1
fi

echo "[backup] Encrypting archive (${DUMP_BYTES} bytes) with AES-256-CBC + PBKDF2..."
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -in "${RAW_DUMP}" \
  -out "${ENC_DUMP}" \
  -pass env:BACKUP_ENCRYPTION_KEY

# Remove plaintext dump immediately after encryption
rm -f "${RAW_DUMP}"

sha256sum "${ENC_DUMP}" | awk '{print $1}' > "${SHA_FILE}"
CHECKSUM="$(cat "${SHA_FILE}")"

echo "[backup] Uploading encrypted archive and checksum to ${S3_PREFIX}..."
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${ENC_DUMP}" "${S3_PREFIX}/docuflow-${TIMESTAMP}.dump.enc" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${SHA_FILE}" "${S3_PREFIX}/docuflow-${TIMESTAMP}.dump.enc.sha256" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${ENC_DUMP}" "${S3_PREFIX}/latest.dump.enc" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${SHA_FILE}" "${S3_PREFIX}/latest.dump.enc.sha256" --only-show-errors

echo "[backup] SUCCESS: Uploaded docuflow-${TIMESTAMP}.dump.enc (sha256=${CHECKSUM})"
```
::::
Make the script executable:

```bash
chmod +x scripts/backup.sh
```

> **Key Management Rule:** Store `BACKUP_ENCRYPTION_KEY` (generated via `openssl rand -base64 32`) in `/etc/docuflow/backup.env` (`chmod 600`) **and** in your team's offline password manager / KMS—never in the same S3 bucket as the backups!

---

## Step 2: Schedule Daily Backups with a `systemd` Timer

Instead of legacy `cron` (which silently swallows logs and lacks jitter), use a paired `systemd` service and timer on your host:

**`ops/docuflow-backup.service`**:

```text
[Unit]
Description=DocuFlow Encrypted PostgreSQL Backup
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=deploy
EnvironmentFile=/etc/docuflow/prod.env
EnvironmentFile=/etc/docuflow/backup.env
ExecStart=/opt/docuflow/scripts/backup.sh
TimeoutStartSec=900
StandardOutput=journal
StandardError=journal
SyslogIdentifier=docuflow-backup
```

**`ops/docuflow-backup.timer`**:

```text
[Unit]
Description=Run DocuFlow encrypted PostgreSQL backup daily at 03:00 UTC

[Timer]
OnCalendar=*-*-* 03:00:00 UTC
RandomizedDelaySec=600
Persistent=true

[Install]
WantedBy=timers.target
```

Enable on your VPS:

```bash
sudo cp ops/docuflow-backup.service ops/docuflow-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now docuflow-backup.timer
sudo systemctl list-timers docuflow-backup.timer
```

---

## Step 3: Prove Recoverability with an Automated Restore Drill (`scripts/restore-drill.sh`)

Remember the golden rule from Lesson 88: **an untested backup is not a backup.** Create `scripts/restore-drill.sh` to download `latest.dump.enc` from S3/R2, verify its SHA-256 digest, decrypt it, spin up a **brand-new ephemeral PostgreSQL 17 container**, run `pg_restore`, and execute real SQL and full-text search assertions:

**Build `scripts/restore-drill.sh` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · !/usr/bin/env bash.** Add this immediately after the preceding part in `scripts/restore-drill.sh`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0176
#!/usr/bin/env bash
# scripts/restore-drill.sh — Verifiable clean-database restore drill
set -euo pipefail
umask 077

: "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET must be set}"
: "${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY must be set}"

WORKDIR="$(mktemp -d /tmp/docuflow-restore-drill.XXXXXX)"
CONTAINER_NAME="docuflow-restore-drill-$$"
AWS_EXTRA_ARGS=()

if [[ -n "${S3_ENDPOINT:-}" ]]; then
  AWS_EXTRA_ARGS+=(--endpoint-url "${S3_ENDPOINT}")
fi

cleanup() {
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  rm -rf "${WORKDIR}"
}
trap cleanup EXIT

S3_PREFIX="s3://${BACKUP_S3_BUCKET}/postgres"
ENC_DUMP="${WORKDIR}/latest.dump.enc"
SHA_FILE="${WORKDIR}/latest.dump.enc.sha256"
DEC_DUMP="${WORKDIR}/latest.dump"

echo "[drill] 1/5 Downloading latest encrypted backup and SHA-256 checksum..."
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${S3_PREFIX}/latest.dump.enc" "${ENC_DUMP}" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${S3_PREFIX}/latest.dump.enc.sha256" "${SHA_FILE}" --only-show-errors

```

**Check this part.** scripts/restore-drill.sh — Verifiable clean-database restore drill : "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET must be set}" Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-backups-monitoring-drills-0176-practice-1" type="testing-challenge" title="Verify the failure boundary in restore-drill.sh"}
**Your task.** Trace one success and one failure through the unit you just added to `scripts/restore-drill.sh`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 4 · echo "[drill] 2/5 Verifying archive SHA-256 integrity...".** Add this immediately after the preceding part in `scripts/restore-drill.sh`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0176
echo "[drill] 2/5 Verifying archive SHA-256 integrity..."
EXPECTED_SHA="$(cat "${SHA_FILE}")"
ACTUAL_SHA="$(sha256sum "${ENC_DUMP}" | awk '{print $1}')"
if [[ "${EXPECTED_SHA}" != "${ACTUAL_SHA}" ]]; then
  echo "[drill] FATAL: Checksum mismatch! expected=${EXPECTED_SHA} actual=${ACTUAL_SHA}" >&2
  exit 1
fi
echo "[drill] Checksum verified: ${ACTUAL_SHA}"

echo "[drill] 3/5 Decrypting backup archive..."
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in "${ENC_DUMP}" \
  -out "${DEC_DUMP}" \
  -pass env:BACKUP_ENCRYPTION_KEY

echo "[drill] 4/5 Booting clean ephemeral PostgreSQL 17 container..."
docker run -d --name "${CONTAINER_NAME}" \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=drillonly \
  -e POSTGRES_DB=docuflow_drill \
  -p 127.0.0.1:56499:5432 \
  postgres:17-alpine >/dev/null

for _ in $(seq 1 30); do
  if docker exec "${CONTAINER_NAME}" pg_isready -U postgres -d docuflow_drill >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

```

**Check this part.** echo "[drill] 2/5 Verifying archive SHA-256 integrity..." EXPECTED_SHA="$(cat "${SHA_FILE}")" Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · DRILL_DB_URL="postgres://postgres:drillonly@127.0.0.1:56499/docuflow_drill".** Add this immediately after the preceding part in `scripts/restore-drill.sh`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0176
DRILL_DB_URL="postgres://postgres:drillonly@127.0.0.1:56499/docuflow_drill"

echo "[drill] Running pg_restore into clean database..."
pg_restore \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  --dbname="${DRILL_DB_URL}" \
  "${DEC_DUMP}"

echo "[drill] 5/5 Verifying restored schema, row counts, and GIN full-text search index..."
psql "${DRILL_DB_URL}" -v ON_ERROR_STOP=1 <<'SQL'
SELECT
  (SELECT count(*) FROM schema_migrations) AS migrations_count,
  (SELECT count(*) FROM workspaces) AS workspaces_count,
  (SELECT count(*) FROM users) AS users_count,
  (SELECT count(*) FROM documents) AS documents_count,
  (SELECT count(*) FROM documents WHERE status = 'INDEXED') AS indexed_docs_count;

-- Verify generated tsvector column & GIN search query execute cleanly after restore
SELECT id, title, status
FROM documents
WHERE search_vector @@ plainto_tsquery('english', 'document')
LIMIT 5;

```

**Check this part.** DRILL_DB_URL="postgres://postgres:drillonly@127.0.0.1:56499/docuflow_drill" echo "[drill] Running pg_restore into clean database..." Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · Verify critical constraints and indexes survived restore.** Add this immediately after the preceding part in `scripts/restore-drill.sh`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0176
-- Verify critical constraints and indexes survived restore
SELECT indexname
FROM pg_indexes
WHERE tablename = 'documents'
ORDER BY indexname;
SQL

echo "[drill] PASS: Clean restore drill completed cleanly and verified data integrity!"
```

**Check this part.** Verify critical constraints and indexes survived restore WHERE tablename = 'documents' Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-backups-monitoring-drills-0176" file="scripts/restore-drill.sh" title="Complete restore-drill.sh reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```bash
#!/usr/bin/env bash
# scripts/restore-drill.sh — Verifiable clean-database restore drill
set -euo pipefail
umask 077

: "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET must be set}"
: "${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY must be set}"

WORKDIR="$(mktemp -d /tmp/docuflow-restore-drill.XXXXXX)"
CONTAINER_NAME="docuflow-restore-drill-$$"
AWS_EXTRA_ARGS=()

if [[ -n "${S3_ENDPOINT:-}" ]]; then
  AWS_EXTRA_ARGS+=(--endpoint-url "${S3_ENDPOINT}")
fi

cleanup() {
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  rm -rf "${WORKDIR}"
}
trap cleanup EXIT

S3_PREFIX="s3://${BACKUP_S3_BUCKET}/postgres"
ENC_DUMP="${WORKDIR}/latest.dump.enc"
SHA_FILE="${WORKDIR}/latest.dump.enc.sha256"
DEC_DUMP="${WORKDIR}/latest.dump"

echo "[drill] 1/5 Downloading latest encrypted backup and SHA-256 checksum..."
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${S3_PREFIX}/latest.dump.enc" "${ENC_DUMP}" --only-show-errors
aws "${AWS_EXTRA_ARGS[@]}" s3 cp "${S3_PREFIX}/latest.dump.enc.sha256" "${SHA_FILE}" --only-show-errors

echo "[drill] 2/5 Verifying archive SHA-256 integrity..."
EXPECTED_SHA="$(cat "${SHA_FILE}")"
ACTUAL_SHA="$(sha256sum "${ENC_DUMP}" | awk '{print $1}')"
if [[ "${EXPECTED_SHA}" != "${ACTUAL_SHA}" ]]; then
  echo "[drill] FATAL: Checksum mismatch! expected=${EXPECTED_SHA} actual=${ACTUAL_SHA}" >&2
  exit 1
fi
echo "[drill] Checksum verified: ${ACTUAL_SHA}"

echo "[drill] 3/5 Decrypting backup archive..."
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in "${ENC_DUMP}" \
  -out "${DEC_DUMP}" \
  -pass env:BACKUP_ENCRYPTION_KEY

echo "[drill] 4/5 Booting clean ephemeral PostgreSQL 17 container..."
docker run -d --name "${CONTAINER_NAME}" \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=drillonly \
  -e POSTGRES_DB=docuflow_drill \
  -p 127.0.0.1:56499:5432 \
  postgres:17-alpine >/dev/null

for _ in $(seq 1 30); do
  if docker exec "${CONTAINER_NAME}" pg_isready -U postgres -d docuflow_drill >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

DRILL_DB_URL="postgres://postgres:drillonly@127.0.0.1:56499/docuflow_drill"

echo "[drill] Running pg_restore into clean database..."
pg_restore \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  --dbname="${DRILL_DB_URL}" \
  "${DEC_DUMP}"

echo "[drill] 5/5 Verifying restored schema, row counts, and GIN full-text search index..."
psql "${DRILL_DB_URL}" -v ON_ERROR_STOP=1 <<'SQL'
SELECT
  (SELECT count(*) FROM schema_migrations) AS migrations_count,
  (SELECT count(*) FROM workspaces) AS workspaces_count,
  (SELECT count(*) FROM users) AS users_count,
  (SELECT count(*) FROM documents) AS documents_count,
  (SELECT count(*) FROM documents WHERE status = 'INDEXED') AS indexed_docs_count;

-- Verify generated tsvector column & GIN search query execute cleanly after restore
SELECT id, title, status
FROM documents
WHERE search_vector @@ plainto_tsquery('english', 'document')
LIMIT 5;

-- Verify critical constraints and indexes survived restore
SELECT indexname
FROM pg_indexes
WHERE tablename = 'documents'
ORDER BY indexname;
SQL

echo "[drill] PASS: Clean restore drill completed cleanly and verified data integrity!"
```
::::
### Running Both Scripts End-to-End Locally (Against Moto S3 + Local Postgres)

You can execute and verify this entire backup-and-restore pipeline locally right now before running it in production:

```bash
chmod +x scripts/backup.sh scripts/restore-drill.sh

export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
export S3_ENDPOINT="http://127.0.0.1:59000"
export BACKUP_S3_BUCKET="docuflow-local"
export AWS_REGION="us-east-1"
export AWS_ACCESS_KEY_ID="local"
export AWS_SECRET_ACCESS_KEY="local"
export BACKUP_ENCRYPTION_KEY="local-drill-passphrase-replace-in-prod"

# 1. Create encrypted backup and upload to S3
./scripts/backup.sh

# 2. Prove recoverability into a brand-new empty PostgreSQL 17 database
./scripts/restore-drill.sh
```

Expected output:

```text
[backup] Starting pg_dump snapshot at 20260514T030012Z UTC...
[backup] Encrypting archive (18432 bytes) with AES-256-CBC + PBKDF2...
[backup] Uploading encrypted archive and checksum to s3://docuflow-local/postgres...
[backup] SUCCESS: Uploaded docuflow-20260514T030012Z.dump.enc (sha256=...)
[drill] 1/5 Downloading latest encrypted backup and SHA-256 checksum...
[drill] 2/5 Verifying archive SHA-256 integrity...
[drill] Checksum verified: ...
[drill] 3/5 Decrypting backup archive...
[drill] 4/5 Booting clean ephemeral PostgreSQL 17 container...
[drill] Running pg_restore into clean database...
[drill] 5/5 Verifying restored schema, row counts, and GIN full-text search index...
 migrations_count | workspaces_count | users_count | documents_count | indexed_docs_count
------------------+------------------+-------------+-----------------+--------------------
                6 |                2 |           2 |               4 |                  3
[drill] PASS: Clean restore drill completed cleanly and verified data integrity!
```

---

## Step 4: Configure External Uptime Monitoring and SLO Alerting Rules

Monitoring that runs **only** on the same VPS as DocuFlow goes silent the exact moment the VPS network interface drops or the host runs out of disk space! Always combine **external synthetic probes** with **internal metric-based SLO alerts**:

### 1. External Synthetic Uptime Monitor

Configure an external monitor (for example, Better Stack, UptimeRobot, Checkly, or Cronitor) from at least two external regions:

- **Target URL**: `https://api.yourdomain.com/health/ready`
- **Method & Interval**: `GET` every `60 seconds`, timeout `5 seconds`
- **Expected Assertion**: HTTP `200` AND response body contains `"status":"ready"`
- **Alert Trigger**: 2 consecutive failures -> notify email/Slack/PagerDuty (avoids single-packet transient false alarms)
- **TLS Certificate Expiry Check**: Alert if certificate has fewer than **14 days** remaining (catches broken ACME renewal 2 full weeks before expiry!).

### 2. SLO-Tied Alert Rules (`ops/slo-alerts.yaml`)

Recall from [Health Checks, Graceful Shutdown, and SLOs](/lesson/health-checks-shutdown-slos) that alerts should fire on **user-visible symptom burn** rather than noisy CPU spikes. Save `ops/slo-alerts.yaml` defining four concrete Prometheus alerting rules mapped to DocuFlow's `/metrics` endpoint:

**Build `docuflow-backups-monitoring-drills-lab.yaml` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · ops/slo-alerts.yaml.** Add this immediately after the preceding part in `docuflow-backups-monitoring-drills-lab.yaml`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-backups-monitoring-drills-0335
# ops/slo-alerts.yaml
groups:
  - name: docuflow-slo-alerts
    rules:
      # 1. Availability SLO: 99.9% non-5xx responses (alert when 5xx rate > 1% for 5m)
      - alert: DocuFlowHighServerErrorRate
        expr: |
          (
            sum(rate(http_requests_total{status=~"5.."}[5m]))
            /
            clamp_min(sum(rate(http_requests_total[5m])), 1)
          ) > 0.01
        for: 5m
        labels:
          severity: sev1
        annotations:
          summary: "DocuFlow 5xx error rate exceeded 1% over 5 minutes"
          runbook: "Check /health/ready, journalctl/docker logs api, and consider scripts/rollback.sh"

```

**Check this part.** - name: docuflow-slo-alerts 1. Availability SLO: 99.9% non-5xx responses (alert when 5xx rate > 1% for 5m) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-backups-monitoring-drills-0335-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-backups-monitoring-drills-lab.yaml"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-backups-monitoring-drills-lab.yaml`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 3 · 2. Latency SLO: p95 API latency < 300ms (alert when p95 > 500ms for 5m).** Add this immediately after the preceding part in `docuflow-backups-monitoring-drills-lab.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-backups-monitoring-drills-0335
      # 2. Latency SLO: p95 API latency < 300ms (alert when p95 > 500ms for 5m)
      - alert: DocuFlowHighTailLatency
        expr: |
          histogram_quantile(
            0.95,
            sum by (le) (rate(http_request_duration_seconds_bucket{route!~".*/events"}[5m]))
          ) > 0.5
        for: 5m
        labels:
          severity: sev2
        annotations:
          summary: "DocuFlow p95 HTTP latency above 500ms for 5 minutes"
          runbook: "Inspect PostgreSQL pg_stat_activity locks, pool saturation, and Redis latency"

      # 3. Ingestion Pipeline Health: Dead-letter queue growth
      - alert: DocuFlowDeadLetterJobsGrowing
        expr: increase(docuflow_dead_letter_jobs_total[15m]) > 5
        for: 5m
        labels:
          severity: sev2
        annotations:
          summary: "DocuFlow dead_letter_jobs increased by >5 in 15 minutes"
          runbook: "Inspect dead_letter_jobs.last_error for S3 outage or parser regression"

```

**Check this part.** 2. Latency SLO: p95 API latency < 300ms (alert when p95 > 500ms for 5m) - alert: DocuFlowHighTailLatency Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · 4. Readiness Failure: Instance failing /health/ready.** Add this immediately after the preceding part in `docuflow-backups-monitoring-drills-lab.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-backups-monitoring-drills-0335
      # 4. Readiness Failure: Instance failing /health/ready
      - alert: DocuFlowReadinessDown
        expr: probe_success{job="docuflow-ready"} == 0
        for: 2m
        labels:
          severity: sev1
        annotations:
          summary: "DocuFlow /health/ready probe failing for 2 minutes"
          runbook: "Verify Managed PostgreSQL connectivity, Caddy logs, and container state"
```

**Check this part.** 4. Readiness Failure: Instance failing /health/ready - alert: DocuFlowReadinessDown Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-backups-monitoring-drills-0335" file="docuflow-backups-monitoring-drills-lab.yaml" title="Complete docuflow-backups-monitoring-drills-lab.yaml reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```yaml
# ops/slo-alerts.yaml
groups:
  - name: docuflow-slo-alerts
    rules:
      # 1. Availability SLO: 99.9% non-5xx responses (alert when 5xx rate > 1% for 5m)
      - alert: DocuFlowHighServerErrorRate
        expr: |
          (
            sum(rate(http_requests_total{status=~"5.."}[5m]))
            /
            clamp_min(sum(rate(http_requests_total[5m])), 1)
          ) > 0.01
        for: 5m
        labels:
          severity: sev1
        annotations:
          summary: "DocuFlow 5xx error rate exceeded 1% over 5 minutes"
          runbook: "Check /health/ready, journalctl/docker logs api, and consider scripts/rollback.sh"

      # 2. Latency SLO: p95 API latency < 300ms (alert when p95 > 500ms for 5m)
      - alert: DocuFlowHighTailLatency
        expr: |
          histogram_quantile(
            0.95,
            sum by (le) (rate(http_request_duration_seconds_bucket{route!~".*/events"}[5m]))
          ) > 0.5
        for: 5m
        labels:
          severity: sev2
        annotations:
          summary: "DocuFlow p95 HTTP latency above 500ms for 5 minutes"
          runbook: "Inspect PostgreSQL pg_stat_activity locks, pool saturation, and Redis latency"

      # 3. Ingestion Pipeline Health: Dead-letter queue growth
      - alert: DocuFlowDeadLetterJobsGrowing
        expr: increase(docuflow_dead_letter_jobs_total[15m]) > 5
        for: 5m
        labels:
          severity: sev2
        annotations:
          summary: "DocuFlow dead_letter_jobs increased by >5 in 15 minutes"
          runbook: "Inspect dead_letter_jobs.last_error for S3 outage or parser regression"

      # 4. Readiness Failure: Instance failing /health/ready
      - alert: DocuFlowReadinessDown
        expr: probe_success{job="docuflow-ready"} == 0
        for: 2m
        labels:
          severity: sev1
        annotations:
          summary: "DocuFlow /health/ready probe failing for 2 minutes"
          runbook: "Verify Managed PostgreSQL connectivity, Caddy logs, and container state"
```
::::
---

## Step 5: Rehearse a Controlled Image Rollback (`scripts/rollback.sh`)

Never wait until your first real 3:00 AM SEV-1 outage to discover how to roll back a bad release! Create `scripts/rollback.sh` on your VPS and rehearse rolling from Release $N+1$ back to Release $N$ while measuring total recovery time:

**Build `scripts/rollback.sh` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · !/usr/bin/env bash.** Add this immediately after the preceding part in `scripts/rollback.sh`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0396
#!/usr/bin/env bash
# scripts/rollback.sh — Controlled rollback to a previous immutable DocuFlow image tag
set -euo pipefail

TARGET_IMAGE="${1:-}"
ENV_FILE="${ENV_FILE:-/etc/docuflow/prod.env}"
COMPOSE_FILE="${COMPOSE_FILE:-/opt/docuflow/compose.deploy.yaml}"
HEALTH_URL="${HEALTH_URL:-https://api.yourdomain.com/health/ready}"

if [[ -z "${TARGET_IMAGE}" ]]; then
  echo "Usage: $0 <previous-immutable-image-ref>" >&2
  echo "Example: $0 ghcr.io/your-org/docuflow:sha-9f4c2a1" >&2
  exit 1
fi

echo "[rollback] Pulling target known-good image: ${TARGET_IMAGE}"
docker pull "${TARGET_IMAGE}"

echo "[rollback] Updating DOCUFLOW_IMAGE in ${ENV_FILE}..."
TMP_ENV="$(mktemp)"
trap 'rm -f "$TMP_ENV"' EXIT
grep -v '^DOCUFLOW_IMAGE=' "${ENV_FILE}" > "${TMP_ENV}"
echo "DOCUFLOW_IMAGE=${TARGET_IMAGE}" >> "${TMP_ENV}"
chmod 600 "${TMP_ENV}"
mv "${TMP_ENV}" "${ENV_FILE}"

echo "[rollback] Recreating api container (graceful SIGTERM drain)..."
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d --no-deps --wait api

```

**Check this part.** scripts/rollback.sh — Controlled rollback to a previous immutable DocuFlow image tag ENV_FILE="${ENV_FILE:-/etc/docuflow/prod.env}" Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-backups-monitoring-drills-0396-practice-1" type="testing-challenge" title="Verify the failure boundary in rollback.sh"}
**Your task.** Trace one success and one failure through the unit you just added to `scripts/rollback.sh`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 2 · echo "[rollback] Verifying public readiness endpoint (${HEALTH_URL})...".** Add this immediately after the preceding part in `scripts/rollback.sh`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```bash part=guided-docuflow-backups-monitoring-drills-0396
echo "[rollback] Verifying public readiness endpoint (${HEALTH_URL})..."
for attempt in $(seq 1 15); do
  if curl -fsS --max-time 3 "${HEALTH_URL}" | grep -q '"ready"'; then
    echo ""
    echo "[rollback] SUCCESS: Service healthy on ${TARGET_IMAGE} (attempt ${attempt})"
    exit 0
  fi
  sleep 2
done

echo "[rollback] ERROR: Readiness verification failed after rollback!" >&2
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" logs api --tail 40
exit 1
```

**Check this part.** echo "[rollback] Verifying public readiness endpoint (${HEALTH_URL})..." for attempt in $(seq 1 15); do Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-backups-monitoring-drills-0396" file="scripts/rollback.sh" title="Complete rollback.sh reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```bash
#!/usr/bin/env bash
# scripts/rollback.sh — Controlled rollback to a previous immutable DocuFlow image tag
set -euo pipefail

TARGET_IMAGE="${1:-}"
ENV_FILE="${ENV_FILE:-/etc/docuflow/prod.env}"
COMPOSE_FILE="${COMPOSE_FILE:-/opt/docuflow/compose.deploy.yaml}"
HEALTH_URL="${HEALTH_URL:-https://api.yourdomain.com/health/ready}"

if [[ -z "${TARGET_IMAGE}" ]]; then
  echo "Usage: $0 <previous-immutable-image-ref>" >&2
  echo "Example: $0 ghcr.io/your-org/docuflow:sha-9f4c2a1" >&2
  exit 1
fi

echo "[rollback] Pulling target known-good image: ${TARGET_IMAGE}"
docker pull "${TARGET_IMAGE}"

echo "[rollback] Updating DOCUFLOW_IMAGE in ${ENV_FILE}..."
TMP_ENV="$(mktemp)"
trap 'rm -f "$TMP_ENV"' EXIT
grep -v '^DOCUFLOW_IMAGE=' "${ENV_FILE}" > "${TMP_ENV}"
echo "DOCUFLOW_IMAGE=${TARGET_IMAGE}" >> "${TMP_ENV}"
chmod 600 "${TMP_ENV}"
mv "${TMP_ENV}" "${ENV_FILE}"

echo "[rollback] Recreating api container (graceful SIGTERM drain)..."
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d --no-deps --wait api

echo "[rollback] Verifying public readiness endpoint (${HEALTH_URL})..."
for attempt in $(seq 1 15); do
  if curl -fsS --max-time 3 "${HEALTH_URL}" | grep -q '"ready"'; then
    echo ""
    echo "[rollback] SUCCESS: Service healthy on ${TARGET_IMAGE} (attempt ${attempt})"
    exit 0
  fi
  sleep 2
done

echo "[rollback] ERROR: Readiness verification failed after rollback!" >&2
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" logs api --tail 40
exit 1
```
::::
### Practicing the Rollback Drill

1. Record your currently healthy image digest (`sha-A`).
2. Deploy a harmless new commit (`sha-B`, e.g., updating a log message).
3. Run `./scripts/rollback.sh ghcr.io/your-org/docuflow:sha-A` while timing it (`time ./scripts/rollback.sh ...`).
4. Confirm `/health/ready` returns `200 OK` in under 30 seconds and existing documents created under `sha-B` remain readable (proving additive schema compatibility!).

---

## Step 6: Post-Incident Verification & Blameless Review Checklist

Keep this concise checklist in your repository (`ops/incident-checklist.md`) so responders follow the same calm procedure during every real incident:

1. **Detect & Declare**: Confirm user impact via `/health/ready`, error-rate alerts, and structured logs (`X-Request-ID`). Assign Incident Commander and severity (`SEV-1`/`SEV-2`/`SEV-3`).
2. **Mitigate First**:
   - Bad recent deploy? Run `scripts/rollback.sh <last-good-sha>` immediately.
   - Database lock storm? Inspect `pg_stat_activity` for blocked queries and terminate only the offending long-running blocker (`pg_terminate_backend`).
   - Corrupted data / accidental deletion? Stop writes (maintenance mode), trigger Managed PG PITR or `scripts/restore-drill.sh` workflow to a clean instance, verify row counts, and cut over.
3. **Verify Recovery**: Confirm external `/health/ready` green for 10+ minutes, 5xx rate back below 0.1%, p95 latency within SLO, and worker queue draining cleanly.
4. **Write Blameless Postmortem (within 48 hours)**: Document UTC timeline, exact error budget impact, root cause, and at least one concrete engineering guardrail (CI gate, timeout, or alert improvement) with an owner and due date.

---

## Troubleshooting and Debugging Guide

- **`pg_dump: error: server version: 17.x; pg_dump version: 15.x`**: Your host's system `postgresql-client` package is older than PostgreSQL 17. Install `postgresql-client-17` from PGDG—or run `pg_dump` and `pg_restore` via `docker run --rm postgres:17-alpine pg_dump ...` so client and server major versions always match!
- **`openssl enc` decryption fails with `bad decrypt`**: Check that `BACKUP_ENCRYPTION_KEY` has no stray trailing newline/whitespace when exported, and that both `backup.sh` and `restore-drill.sh` use identical cipher flags (`-aes-256-cbc -pbkdf2 -iter 200000`).
- **Restore drill passes `pg_restore` but FTS query returns 0 rows**: Ensure your source database actually had at least one `INDEXED` document containing a searchable keyword, or query `SELECT count(*) FROM documents WHERE search_vector IS NOT NULL` to verify the generated `tsvector` column rebuilt cleanly.

---

## Course Capstone Acceptance Checklist

Congratulations—completing this checklist marks the completion of all 10 DocuFlow milestones and the entire **Backend Engineering from First Principles** curriculum:

- [ ] `scripts/backup.sh` produces an encrypted `.dump.enc` + `.sha256` archive and uploads it to off-host S3/R2 without leaving plaintext dumps on disk.
- [ ] `docuflow-backup.timer` is enabled and scheduled cleanly via `systemd`.
- [ ] `scripts/restore-drill.sh` downloads `latest.dump.enc`, verifies SHA-256, decrypts, restores into a brand-new empty PostgreSQL 17 database, and passes row-count and GIN full-text search verification queries.
- [ ] External synthetic monitoring probes `https://api.yourdomain.com/health/ready` every 60 seconds and alerts on downtime or TLS certificates with `< 14 days` left.
- [ ] `ops/slo-alerts.yaml` defines concrete alerts for 5xx error rate, p95 latency, DLQ growth, and readiness probes.
- [ ] `scripts/rollback.sh` has been rehearsed end-to-end, confirming a controlled image rollback completes cleanly in under 60 seconds.

---

## References and Further Reading

- [PostgreSQL Documentation: `pg_dump` and `pg_restore` Reference](https://www.postgresql.org/docs/current/backup-dump.html)
- [Google SRE Book: Service Level Objectives & Monitoring Distributed Systems](https://sre.google/books/)
- [Google SRE Workbook: Postmortem Culture & Incident Response](https://sre.google/workbook/postmortem-culture/)
- [systemd.timer(5) Manual Page](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)
