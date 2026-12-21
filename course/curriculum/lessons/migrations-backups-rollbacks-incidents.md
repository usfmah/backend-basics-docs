## Prerequisites and Learning Objectives

This lesson builds directly on [Transactions, ACID, Isolation, and MVCC](/lesson/transactions-acid-mvcc), [Isolation Levels, Row Locking, and Deadlocks](/lesson/isolation-locking-deadlocks), [Connection Pooling and Safe Database Migrations](/lesson/connection-pooling-migrations), and [Reverse Proxies, DNS, TLS Automation, and Production Configuration](/lesson/reverse-proxies-dns-tls-production).

Deploying new application code is reversible in seconds: you simply point traffic back to the previous container image. **Database changes and data loss are not.** A careless `ALTER TABLE` can lock your entire `documents` table for five minutes during peak traffic; a broken `DELETE` without a verified backup can end a company permanently.

By the end of this lesson, you will be able to:

- Execute **zero-downtime schema changes** using the **Expand-and-Contract** pattern so old and new application versions run safely side-by-side.
- Identify **PostgreSQL DDL lock hazards** (`ACCESS EXCLUSIVE` lock queues) and use lock-safe alternatives (`CREATE INDEX CONCURRENTLY`, `NOT VALID` constraints, `lock_timeout`).
- Compare **logical backups** (`pg_dump --format=custom`) versus **physical base backups + WAL archiving** for **Point-in-Time Recovery (PITR)**.
- Define and calculate **RPO (Recovery Point Objective)** and **RTO (Recovery Time Objective)** and explain why an untested backup is operationally identical to no backup.
- Distinguish **application rollbacks** from **database rollbacks** (and why roll-forward fixes usually beat destructive `DOWN` migrations).
- Run a structured **incident response** with clear roles, severity levels, runbooks, and **blameless postmortems**.

---

## The Engineering Problem: Why Naive Deployments Cause Outages

Consider what happens during a rolling deployment when you rename `documents.title` to `documents.display_title` in a single migration:

1. Migration runs: `ALTER TABLE documents RENAME COLUMN title TO display_title;`.
2. For 30 seconds while old container instances finish draining and new container instances boot, old code still executes `SELECT title FROM documents`.
3. Every single request hitting an old instance crashes with `42703: column "title" does not exist`!
4. Worse, if the new release has a bug and you roll back to the previous Docker image, the old image **cannot even start** because the database column it expects is already gone!

And even without renaming columns, running a naive `CREATE INDEX idx_docs_status ON documents (status)` on a 20-million-row table takes a `SHARE` lock that **blocks every `INSERT`, `UPDATE`, and `DELETE`** for minutes—turning a routine migration into a full production outage.

---

## Zero-Downtime Schema Changes: The Expand-and-Contract Pattern

To keep both Release $N$ and Release $N+1$ working simultaneously—and to guarantee you can safely roll back application code at any moment—never perform breaking schema changes in one step. Use **Expand-and-Contract** across three distinct releases:

```mermaid
flowchart LR
    P1["Phase 1: EXPAND (Migration + Deploy N+1)\nAdd nullable new_col; app dual-writes old_col and new_col; reads fallback old_col"]
    P2["Phase 2: BACKFILL & SWITCH (Batch Job + Deploy N+2)\nBackfill historical rows in small chunks; add NOT VALID constraint + VALIDATE; app reads new_col"]
    P3["Phase 3: CONTRACT (Deploy N+3 + Cleanup Migration)\nStop writing old_col; after rollback window passes, DROP COLUMN old_col"]

    P1 --> P2 --> P3
```

Let's trace renaming `documents.title` -> `documents.display_title` with zero downtime:

1. **Phase 1 — Expand**:
   - Migration adds `display_title TEXT` as **nullable** (instant metadata-only change in PostgreSQL).
   - Deploy Release $N+1$: every `INSERT`/`UPDATE` writes **both** `title` and `display_title`; every `SELECT` reads `COALESCE(display_title, title)`.
   - Notice: While Release $N$ is still draining, it keeps working on `title`. If Release $N+1$ must be rolled back, Release $N$ still works cleanly!
2. **Phase 2 — Backfill & Switch**:
   - Run an idempotent throttled script backfilling rows where `display_title IS NULL` in batches of 1,000 rows (avoiding giant single transactions that bloat WAL and hold locks).
   - Add a `NOT NULL` check safely via `NOT VALID` + `VALIDATE CONSTRAINT` (detailed below).
   - Deploy Release $N+2$: reads exclusively from `display_title` (still dual-writing `title` if you want one extra safety window).
3. **Phase 3 — Contract**:
   - Deploy Release $N+3$: stops referencing `title` completely.
   - Once Release $N+3$ is stable and past the rollback window, run the cleanup migration `ALTER TABLE documents DROP COLUMN title`.

---

## PostgreSQL DDL Lock Hazards and Safe Alternatives

PostgreSQL coordinates concurrent queries with table-level locks. The most dangerous lock is **`ACCESS EXCLUSIVE`**, which conflicts with *every* other lock mode—including plain `SELECT` queries!

Even more insidious is **lock queuing**: suppose a long analytics query holds a tiny `ACCESS SHARE` lock (`SELECT`) for 20 seconds. Your migration runs `ALTER TABLE documents ...`, which requests `ACCESS EXCLUSIVE` and waits behind the 20-second `SELECT`. Now **every new incoming `SELECT`, `INSERT`, and `UPDATE`** queues *behind* the waiting `ACCESS EXCLUSIVE` lock—freezing your entire API for 20 seconds even though the `ALTER TABLE` itself only needed 1 millisecond!

Always protect DDL migrations with a strict **`lock_timeout`** and retry loop:

```sql
SET lock_timeout = '3s';
SET statement_timeout = '15s';
```

If the migration cannot acquire its lock within 3 seconds, it aborts cleanly instead of blocking user traffic—and you retry moments later.

### Safe vs. Dangerous PostgreSQL Operations

| Operation | Unsafe Form (Locks Production!) | Zero-Downtime Safe Form |
| :--- | :--- | :--- |
| **Add an index** | `CREATE INDEX idx_foo ON documents(status);` (blocks all writes for minutes) | `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_foo ON documents(status);` (cannot run inside `BEGIN ... COMMIT`, takes no write-blocking lock) |
| **Add a column with default** | Pre-PG11 rewrote entire table; **volatile** defaults like `DEFAULT random()` still rewrite the entire table under `ACCESS EXCLUSIVE`! | In PostgreSQL 11+, constant defaults (`DEFAULT 'QUEUED'`, `DEFAULT 0`) are instant metadata-only! For volatile defaults, add nullable first, backfill in batches, then `SET DEFAULT`. |
| **Add `CHECK` or `FOREIGN KEY` constraint** | `ALTER TABLE documents ADD CONSTRAINT chk_size CHECK (byte_size > 0);` (scans whole table under `ACCESS EXCLUSIVE`) | Step 1: `ADD CONSTRAINT chk_size CHECK (byte_size > 0) NOT VALID;` (brief lock, enforces on new rows only). Step 2: `VALIDATE CONSTRAINT chk_size;` (scans existing rows under `SHARE UPDATE EXCLUSIVE`—does **not** block reads or writes!). |
| **Change column type** | `ALTER TABLE documents ALTER COLUMN byte_size TYPE BIGINT;` (rewrites entire table under `ACCESS EXCLUSIVE`) | Expand-and-Contract: add `byte_size_v2 BIGINT`, dual-write, backfill, swap, drop old column. |
| **Drop an index** | `DROP INDEX idx_old;` (takes `ACCESS EXCLUSIVE`) | `DROP INDEX CONCURRENTLY IF EXISTS idx_old;` |

> **Important Note on `CREATE INDEX CONCURRENTLY`:** PostgreSQL forbids running `CONCURRENTLY` inside a multi-statement transaction block (`BEGIN ... COMMIT`). If a concurrent index build fails midway (for example, duplicate values on a `UNIQUE` index), PostgreSQL leaves an `INVALID` index behind—check `pg_index.indisvalid = false` and `DROP INDEX CONCURRENTLY` before retrying.

---

## Backup Strategies: Logical `pg_dump` vs. Physical Base Backups + WAL (PITR)

Database replication (studied in [Concurrency, Parallelism, Horizontal Scaling, Load Balancing, and DB Replication](/lesson/horizontal-scaling-replication)) protects against **hardware failure**, NOT against **human or software errors**. If a buggy script runs `DELETE FROM documents;` without a `WHERE` clause, streaming replication dutifully replicates that `DELETE` to every read replica in 10 milliseconds! Only **isolated, immutable backups** save you from logical corruption and accidental deletion.

Two metrics govern every backup architecture:

- **RPO (Recovery Point Objective)**: Maximum acceptable amount of **data loss** measured in time (e.g., "RPO = 5 minutes" means at most the last 5 minutes of writes can be lost).
- **RTO (Recovery Time Objective)**: Maximum acceptable **downtime** to restore service from scratch (e.g., "RTO = 30 minutes").

### Strategy 1: Logical Backups (`pg_dump --format=custom`)

`pg_dump` opens a single `REPEATABLE READ` snapshot transaction (leveraging MVCC!) and exports every schema definition and row into a portable, compressed archive file:

```bash
pg_dump --format=custom --compress=9 --no-owner --no-privileges \
  --file="docuflow-$(date -u +%Y%m%dT%H%M%SZ).dump" "$DATABASE_URL"
```

- **Strengths**: Portable across PostgreSQL major versions and cloud providers; supports selective restoration of a single table via `pg_restore -t documents`; trivial to encrypt (`age`/`gpg`/`openssl`) and upload to off-host S3 with Object Lock.
- **Limitations**: RPO equals the backup schedule interval (if you dump nightly at 02:00 UTC and a bug wipes data at 14:00 UTC, you lose 12 hours of data). On multi-terabyte databases, replaying `pg_restore` and rebuilding GIN/B-tree indexes can take hours (high RTO).

### Strategy 2: Physical Base Backups + Continuous WAL Archiving (PITR)

Recall from [Database Storage, Pages, Write-Ahead Logging (WAL), and B-Trees](/lesson/storage-pages-wal-btrees) that PostgreSQL writes every single page modification to its sequential **Write-Ahead Log (WAL)** segments (`16 MB` each).

With **Point-in-Time Recovery (PITR)** (using tools like `pgBackRest`, `WAL-G`, or managed services like AWS RDS / Cloud SQL / Neon):

1. PostgreSQL periodically takes a binary snapshot of the entire data directory (`pg_basebackup`).
2. Every time a 16 MB WAL segment fills (or every 60 seconds via `archive_timeout`), PostgreSQL ships that immutable WAL file straight to S3.
3. If an accidental `DROP TABLE` happens at `14:23:18 UTC`, you restore the latest base backup and instruct PostgreSQL to replay WAL segments up to **`recovery_target_time = '2026-05-12 14:23:15 UTC'`**—recovering every committed transaction up to 3 seconds before the mistake!

```mermaid
flowchart LR
    PG["Primary PostgreSQL 17"] -->|"Daily Physical Snapshot"| BASE["S3 Base Backup (00:00 UTC)"]
    PG -->|"Continuous WAL Archiving (every 60s)"| WAL["S3 WAL Segments (00:01 .. 14:23 UTC)"]
    BASE --> RESTORE["Clean Recovery PostgreSQL Instance"]
    WAL -->|"Replay up to 14:23:15 UTC (3s before accidental DROP)"| RESTORE
```

- **Typical RPO**: Seconds to 1–5 minutes.
- **Typical RTO**: Minutes (proportional to base backup download + WAL replay window).

### The Golden Rule: An Untested Backup Is Not a Backup

Countless production postmortems share the exact same sentence: *"We had nightly backups running for two years, and when we finally needed them, the archive was 0 bytes / encrypted with a lost key / failed to restore due to a missing extension."*

You only *have* a backup once an automated **restore drill** regularly downloads the encrypted archive from S3, decrypts it, runs `pg_restore` into a **brand-new empty database**, and executes verification queries (`COUNT(*)`, full-text search query) proving the restored data is intact. We automate this exact drill for DocuFlow in Lesson 92.

---

## Application Rollbacks vs. Database Rollbacks

When a fresh deployment spikes 5xx errors:

- **Application rollback (fast & safe)**: Redeploy the previous immutable container image tag (`docuflow:sha-a1b2c3d`). Because you followed Expand-and-Contract, the previous image remains 100% compatible with the current database schema.
- **Why destructive `DOWN` SQL migrations are usually a trap**: Suppose `007_add_tags.sql` added a column, and you ran `007_down.sql` (`DROP COLUMN tags`) 20 minutes after launch. Any real customer data written into `tags` during those 20 minutes is permanently destroyed! Unless a migration failed *before* traffic arrived, prefer **rolling back the app image** while keeping additive schema changes in place, or shipping a targeted **roll-forward** SQL fix.

---

## Incident Response, Severity Levels, Runbooks, and Blameless Postmortems

Even well-engineered systems fail: an upstream cloud region degrades, a TLS certificate hits an unexpected edge case, or a memory leak surfaces under a new customer workload. How your team responds determines whether a hiccup lasts 8 minutes or 8 hours.

### Severity Classification

| Severity | Definition | Response Expectation |
| :--- | :--- | :--- |
| **SEV-1 (Critical)** | Complete service outage, data corruption/loss, or active cross-tenant security breach | Immediate page 24/7; dedicated Incident Commander; status updates every 15–30 min |
| **SEV-2 (High)** | Major degradation (e.g., background PDF ingestion stalled, p99 latency 10x SLO, elevated 5xx > 5%) | Immediate investigation during waking/on-call hours; mitigate first, root-cause second |
| **SEV-3 (Medium)** | Minor feature impaired or non-urgent redundancy loss (e.g., Redis cache down while fail-open API stays healthy) | Fix during normal business hours |

### Structured Incident Roles

1. **Incident Commander (IC)**: Coordinates response, tracks hypotheses, decides when to roll back vs. escalate, and keeps responders focused on **mitigation before root-cause forensics**.
2. **Operations Lead (Responder)**: Executes commands from the **runbook** (checking `/health/ready`, `journalctl`, DB locks, triggering image rollback).
3. **Communications Lead**: Posts clear, jargon-free updates to stakeholders and status pages so engineers aren't interrupted mid-outage.

### Blameless Postmortems

After service is restored and verified, write a concise **blameless postmortem** within 48 hours covering:

1. **Summary & Customer Impact** (exact UTC window, affected endpoints, SLO error budget burned).
2. **Timeline** (detection, mitigation actions, resolution—timestamps in UTC).
3. **Root Cause & Contributing Factors** (ask *"what system guardrails were missing?"* instead of *"who typed the wrong command?"*).
4. **Action Items with Owners & Deadlines** (for example: *"Add `SET lock_timeout = '3s'` to `migrate.mjs`"* or *"Add CI gate rejecting migrations without `CONCURRENTLY`"*).

Blaming individuals teaches engineers to hide mistakes and avoid touching risky systems. Fixing systems—adding CI checks, timeouts, and automated restore drills—permanently eliminates entire classes of future incidents.

---

## Executable Local Experiment: Simulating Lock Contention & `lock_timeout` Protection in PostgreSQL

If you have DocuFlow's local PostgreSQL 17 container running (`docker compose up -d db`), run this Node.js 24 script to observe live PostgreSQL DDL lock contention—and prove how `SET lock_timeout` prevents a migration from hanging production queries.

- **Filename**: `pg-lock-timeout-lab.mjs`
- **Dependencies**: `pg` (already installed in `docuflow/`)
- **Command**: `DATABASE_URL=postgres://postgres:localonly@127.0.0.1:56432/docuflow node pg-lock-timeout-lab.mjs`

**Build `migrations-backups-rollbacks-incidents-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · pg-lock-timeout-lab.mjs.** Add this immediately after the preceding part in `migrations-backups-rollbacks-incidents-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-migrations-backups-rollbacks-incidents-0187
// pg-lock-timeout-lab.mjs
import { Client } from 'pg';
import process from 'node:process';

const connectionString =
  process.env.DATABASE_URL ?? 'postgres://postgres:localonly@127.0.0.1:56432/docuflow';

const reader = new Client({ connectionString });
const migrator = new Client({ connectionString });

await reader.connect();
await migrator.connect();

try {
  // Setup an isolated scratch table so we never touch DocuFlow tables
  await migrator.query(`
    CREATE TABLE IF NOT EXISTS _lock_lab_items (
      id SERIAL PRIMARY KEY,
      label TEXT NOT NULL
    )
  `);

  // Session 1: Simulate a slow transaction holding an ACCESS SHARE lock
  await reader.query('BEGIN');
  await reader.query('SELECT count(*) FROM _lock_lab_items');
  console.log('[Reader] Holding ACCESS SHARE lock inside open transaction...');

```

**Check this part.** import { Client } from 'pg'; import process from 'node:process'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-migrations-backups-rollbacks-incidents-0187-practice-1" type="testing-challenge" title="Verify the failure boundary in migrations-backups-rollbacks-incidents-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `migrations-backups-rollbacks-incidents-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · Session 2: Attempt DDL protected by a strict 500ms lock_timeout.** Add this immediately after the preceding part in `migrations-backups-rollbacks-incidents-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-migrations-backups-rollbacks-incidents-0187
  // Session 2: Attempt DDL protected by a strict 500ms lock_timeout
  await migrator.query("SET lock_timeout = '500ms'");
  const start = Date.now();
  try {
    await migrator.query('ALTER TABLE _lock_lab_items ADD COLUMN IF NOT EXISTS note TEXT');
    console.log('[Migrator] Unexpectedly succeeded while lock was held');
  } catch (err) {
    console.log(
      `[Migrator] Safely aborted after ${Date.now() - start} ms (code=${err.code}): ${err.message}`,
    );
  }

  // Release the reader transaction and retry the migration safely
  await reader.query('COMMIT');
  console.log('[Reader] Committed transaction and released lock.');

  await migrator.query('ALTER TABLE _lock_lab_items ADD COLUMN IF NOT EXISTS note TEXT');
  console.log('[Migrator] Retry succeeded cleanly with zero lock queue buildup!');

  await migrator.query('DROP TABLE IF EXISTS _lock_lab_items');
} finally {
  await reader.end();
  await migrator.end();
}
```

**Check this part.** Session 2: Attempt DDL protected by a strict 500ms lock_timeout await migrator.query("SET lock_timeout = '500ms'"); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-migrations-backups-rollbacks-incidents-0187" file="migrations-backups-rollbacks-incidents-lab.mjs" title="Complete migrations-backups-rollbacks-incidents-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// pg-lock-timeout-lab.mjs
import { Client } from 'pg';
import process from 'node:process';

const connectionString =
  process.env.DATABASE_URL ?? 'postgres://postgres:localonly@127.0.0.1:56432/docuflow';

const reader = new Client({ connectionString });
const migrator = new Client({ connectionString });

await reader.connect();
await migrator.connect();

try {
  // Setup an isolated scratch table so we never touch DocuFlow tables
  await migrator.query(`
    CREATE TABLE IF NOT EXISTS _lock_lab_items (
      id SERIAL PRIMARY KEY,
      label TEXT NOT NULL
    )
  `);

  // Session 1: Simulate a slow transaction holding an ACCESS SHARE lock
  await reader.query('BEGIN');
  await reader.query('SELECT count(*) FROM _lock_lab_items');
  console.log('[Reader] Holding ACCESS SHARE lock inside open transaction...');

  // Session 2: Attempt DDL protected by a strict 500ms lock_timeout
  await migrator.query("SET lock_timeout = '500ms'");
  const start = Date.now();
  try {
    await migrator.query('ALTER TABLE _lock_lab_items ADD COLUMN IF NOT EXISTS note TEXT');
    console.log('[Migrator] Unexpectedly succeeded while lock was held');
  } catch (err) {
    console.log(
      `[Migrator] Safely aborted after ${Date.now() - start} ms (code=${err.code}): ${err.message}`,
    );
  }

  // Release the reader transaction and retry the migration safely
  await reader.query('COMMIT');
  console.log('[Reader] Committed transaction and released lock.');

  await migrator.query('ALTER TABLE _lock_lab_items ADD COLUMN IF NOT EXISTS note TEXT');
  console.log('[Migrator] Retry succeeded cleanly with zero lock queue buildup!');

  await migrator.query('DROP TABLE IF EXISTS _lock_lab_items');
} finally {
  await reader.end();
  await migrator.end();
}
```
::::
Expected output:

```text
[Reader] Holding ACCESS SHARE lock inside open transaction...
[Migrator] Safely aborted after 504 ms (code=55P03): canceling statement due to lock timeout
[Reader] Committed transaction and released lock.
[Migrator] Retry succeeded cleanly with zero lock queue buildup!
```

Error code `55P03` (`lock_not_available`) is PostgreSQL doing exactly what we asked: refusing to pile incoming API queries behind a blocked `ACCESS EXCLUSIVE` lock!

---

## Common Mistakes and Production Failure Scenarios

| Mistake | Failure Mode | Prevention |
| :--- | :--- | :--- |
| Running `CREATE INDEX` without `CONCURRENTLY` on a busy table | Blocks all `INSERT`/`UPDATE`/`DELETE` queries for minutes | Always run `CREATE INDEX CONCURRENTLY` outside a transaction block |
| Storing database backups on the same VPS disk as PostgreSQL | Disk failure, ransomware, or accidental server deletion destroys both the DB and its backups | Encrypt and push backups to a separate off-host S3/R2 bucket with versioning and retention lock |
| Dropping a column in the same deploy that removes it from application code | Rolling-deploy overlap causes instant 500 errors on draining containers; rollbacks break | Use Expand-and-Contract across separate releases |
| Treating replication as a backup | Accidental `UPDATE ...` missing a `WHERE` clause replicates instantaneously to all replicas | Combine replication (HA) with PITR WAL archiving + periodic verified `pg_dump` archives |
| Debugging root cause for 40 minutes while users see 500s | Unnecessary SLO burn and customer pain | **Mitigate first** (roll back or fail over to restore health), then analyze logs and metrics |

---

## Exercises and Knowledge Checks

1. **Expand-and-Contract Design**: You want to split `users.full_name` into `users.first_name` and `users.last_name` on a live database handling 500 requests/second. Outline all three phases (Expand, Backfill & Switch, Contract) and prove why rolling back the application during Phase 1 or Phase 2 never causes SQL errors.
2. **RPO/RTO Calculation**: A startup runs `pg_dump` once every 24 hours at 03:00 UTC. Restoring the dump and rebuilding indexes takes 45 minutes. What are their worst-case **RPO** and **RTO**? How does adding continuous WAL archiving (every 60s) change their RPO?
3. **Constraint Lock Safety**: Why is `ALTER TABLE documents ADD CONSTRAINT chk_title_len CHECK (length(title) <= 200) NOT VALID;` followed by `VALIDATE CONSTRAINT chk_title_len;` drastically safer than running `ADD CONSTRAINT` without `NOT VALID`?
4. **Postmortem Rewrite**: Rewrite this blame-oriented postmortem statement into a blameless systems-oriented finding + actionable engineering fix: *"Bob carelessly ran a migration during peak traffic without checking active queries and took down checkout."*

---

::::exercise{id="ex-m11-expand-contract" type="your-turn" title="A new nullable column is deployed while old instances still serve traffic. Sequence the schema expansion, dual-compatible application release, backfill, and constraint tightening."}
**Your task.** Old and new binaries overlap during a rolling deploy.

**Constraints.** Use only concepts introduced in this lesson. Keep the example isolated and state the assumption behind your answer.

**Acceptance criteria.** Your response includes a reproducible check, the expected result, and one limitation of the chosen approach.

:::hint{title="Start with the invariant"}
Write down which state or behavior must remain true when the request is repeated or a dependency fails.
:::

:::hint{title="Choose one observable check"}
Turn the invariant into an assertion, query result, route status, or measured plan that another learner can reproduce.
:::

:::solution
Deploy the nullable column first because old binaries ignore it. Next deploy code that can read both representations and writes both fields, backfill old rows in bounded batches, verify that no row is missing the new values, then make the new fields required. At each rolling-release boundary, the schema accepts both old and new binaries. A rollback remains safe until the contract phase; before dropping old columns, confirm every live binary and rollback artifact uses the new fields.

**Trade-off.** The reference answer assumes the scale and failure model stated in the prompt. Different workloads can justify another design if the same invariant is verified.

**Verification.** Complete the task in the lesson’s existing lab or test file, run its stated command, and compare the observed result with the acceptance criteria.
:::
::::

## References and Further Reading

- [PostgreSQL Documentation: Explicit Locking & Lock Modes](https://www.postgresql.org/docs/current/explicit-locking.html)
- [PostgreSQL Documentation: Backup and Restore (Logical & PITR)](https://www.postgresql.org/docs/current/backup.html)
- [Google SRE Book: Managing Incidents & Postmortem Culture](https://sre.google/books/)
- [Martin Fowler: Evolutionary Database Design](https://martinfowler.com/articles/evodb.html)
