## Where DocuFlow Stands and Milestone 6 (Part 1) Goals

At the end of [DocuFlow Milestone 5: Integrity Verification, Quotas, Secure Downloads, and Cleanup](/lesson/docuflow-quotas-downloads-cleanup), your `docuflow/` application validates uploaded PDFs and UTF-8 plain text files, enforces atomic PostgreSQL workspace quotas, stores raw objects in private S3 storage (`127.0.0.1:59000`), and transitions uploaded documents from `PENDING_UPLOAD` to `QUEUED`.

Right now, however, documents stay `QUEUED` forever—no background worker exists to claim and process them.

In **Milestone 6 (Part 1)**, we build the durable **PostgreSQL job leasing and worker engine**:

1. Author `migrations/004_processing_pipeline.sql` adding `attempts`, `next_run_at`, `lease_expires_at`, `extracted_text`, `page_count`, and `last_error` to `documents`, creating the partial index `idx_documents_runnable`, and creating the `dead_letter_jobs` table.
2. Implement `IngestionWorkerService` with:
   - Atomic `SELECT ... FOR UPDATE SKIP LOCKED` job claiming inside an `UPDATE ... RETURNING` query.
   - A 60-second **visibility timeout (lease)** so crashed workers never trap documents in `PROCESSING`.
   - **Monotonic attempt fencing** (`WHERE id = $1 AND attempts = $2 AND status = 'PROCESSING'`) so stalled zombie workers cannot overwrite fresh state after losing their lease.
   - A non-overlapping polling loop guarded by `process.env.NODE_ENV !== 'test'` and clean `BeforeApplicationShutdown` draining.
3. Wire `ProcessingModule` into `AppModule` and prove concurrency safety, expired-lease recovery, and stale-write fencing with automated Vitest integration tests.

### Conceptual Prerequisites

This milestone applies [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox) and [Delivery Guarantees, Acknowledgments, Backoff, Idempotency, and DLQs](/lesson/delivery-guarantees-retries-dlq).

---

## Architecture and Directory Structure

```mermaid
flowchart TD
    Upload["Documents Upload Endpoint (status -> QUEUED)"] --> PG["PostgreSQL 17 (documents + idx_documents_runnable)"]
    PG -->|Atomic UPDATE + FOR UPDATE SKIP LOCKED| W1["IngestionWorkerService (Worker Instance 1)"]
    PG -->|Atomic UPDATE + FOR UPDATE SKIP LOCKED| W2["IngestionWorkerService (Worker Instance 2)"]
    W1 -->|Read via DOCUMENT_CONTENT_READER| Reader["Content Reader Adapter (Stubbed here; S3 + PDF in Part 2)"]
    W1 -->|Fenced UPDATE WHERE id=$1 AND attempts=$2 AND status='PROCESSING'| PG
    W1 -.->|Lease expired after 60s -> reclaimed with attempts+1| W2
```

New and modified files in `docuflow/`:

```text
docuflow/
├── migrations/
│   └── 004_processing_pipeline.sql             (new: queue columns, partial index, dead_letter_jobs)
├── src/
│   ├── app.module.ts                           (updated: imports ProcessingModule)
│   └── processing/
│       ├── processing.types.ts                 (new: ClaimedDocumentJob, reader contract & token)
│       ├── ingestion-worker.service.ts         (new: SKIP LOCKED leasing, fencing, polling loop)
│       └── processing.module.ts                (new: NestJS module wiring)
└── test/
    └── ingestion-leasing.e2e.spec.ts           (new: concurrency, lease-recovery & fencing tests)
```

No new npm packages are needed for Part 1—we use PostgreSQL via `DatabaseService` (`pg`) and NestJS lifecycle hooks (`OnModuleInit`, `BeforeApplicationShutdown`).

---

## Step 1: Author Migration `004_processing_pipeline.sql`

Create `migrations/004_processing_pipeline.sql`:

```sql
-- migrations/004_processing_pipeline.sql
-- Adds durable job leasing columns, extracted content metadata, runnable partial index,
-- and the dead_letter_jobs quarantine table.

ALTER TABLE documents
  ADD COLUMN attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_run_at      timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN lease_expires_at timestamptz,
  ADD COLUMN extracted_text   text,
  ADD COLUMN page_count       integer     CHECK (page_count IS NULL OR page_count >= 0),
  ADD COLUMN last_error       text;

-- Partial index covers ONLY runnable or leased rows so polling ignores millions of INDEXED docs
CREATE INDEX idx_documents_runnable
  ON documents (next_run_at ASC, id ASC)
  WHERE status IN ('QUEUED', 'PROCESSING');

-- Dead-Letter Queue (DLQ) for permanent extraction failures and exhausted retries
CREATE TABLE dead_letter_jobs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id   text        NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  workspace_id  text        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  object_key    text,
  mime_type     text        NOT NULL,
  attempts      integer     NOT NULL CHECK (attempts > 0),
  error_code    text        NOT NULL,
  error_message text        NOT NULL,
  failed_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_dead_letter_jobs_workspace_failed
  ON dead_letter_jobs (workspace_id, failed_at DESC);
```

### Non-Obvious Design Decisions

- **Two distinct timestamps (`next_run_at` and `lease_expires_at`)**: Using `next_run_at` for retry backoff while `status = 'QUEUED'` and setting both `lease_expires_at` and `next_run_at` to `now() + interval '60 seconds'` while `status = 'PROCESSING'` makes the partial index `idx_documents_runnable` serve *both* newly due queued jobs and expired leases in a single ordered B-tree scan!
- **`dead_letter_jobs` foreign keys with `ON DELETE CASCADE`**: Deleting a workspace or document cleanly removes its associated DLQ records without leaving orphan rows, while keeping `workspace_id` directly on the table so operators can query DLQ health per tenant cleanly.
- **No default on `extracted_text` or `page_count`**: `NULL` cleanly distinguishes "not yet extracted" from an empty-text scanned PDF (`extracted_text = ''`, `page_count = 3`).

Run the migration against your running PostgreSQL 17 container:

```bash
export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
npm run db:migrate
```

Expected output:

```text
[migrate] Applying 004_processing_pipeline.sql...
[migrate] Done. Applied 1 new migration(s).
```

---

## Step 2: Define Processing Contracts and DI Token

Create `src/processing/processing.types.ts`:

```ts
// src/processing/processing.types.ts
export interface ClaimedDocumentJob {
  id: string;
  workspaceId: string;
  objectKey: string | null;
  mimeType: 'application/pdf' | 'text/plain';
  attempts: number;
}

export interface ExtractedDocumentContent {
  text: string;
  pageCount: number;
}

export interface DocumentContentProcessor {
  extract(job: ClaimedDocumentJob): Promise<ExtractedDocumentContent>;
}

export const DOCUMENT_CONTENT_PROCESSOR = Symbol('DOCUMENT_CONTENT_PROCESSOR');
```

Separating `DocumentContentProcessor` behind a NestJS DI Symbol token lets Part 1 thoroughly test the leasing, fencing, and polling mechanics in isolation—and lets Part 2 plug in real S3 + `pdf-parse` extraction with zero changes to the SQL leasing engine.

---

## Step 3: Implement `IngestionWorkerService`

Create `src/processing/ingestion-worker.service.ts`:

**Build `src/processing/processing.types.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 11 · src/processing/ingestion-worker.service.ts.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
// src/processing/ingestion-worker.service.ts
import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import {
  DOCUMENT_CONTENT_PROCESSOR,
  type ClaimedDocumentJob,
  type DocumentContentProcessor,
  type ExtractedDocumentContent,
} from './processing.types.js';

export const DEFAULT_LEASE_SECONDS = 60;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;

interface ClaimedRow {
  id: string;
  workspace_id: string;
  object_key: string | null;
  mime_type: 'application/pdf' | 'text/plain';
  attempts: number;
}

```

**Check this part.** src/processing/ingestion-worker.service.ts BeforeApplicationShutdown, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-job-leasing-workers-0150-practice-1" type="testing-challenge" title="Verify the failure boundary in processing.types.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/processing/processing.types.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 11 · @Injectable().** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
@Injectable()
export class IngestionWorkerService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly logger = new Logger(IngestionWorkerService.name);
  private timer?: NodeJS.Timeout;
  private inFlightTick?: Promise<void>;
  private shuttingDown = false;

  constructor(
    private readonly db: DatabaseService,
    @Inject(DOCUMENT_CONTENT_PROCESSOR)
    private readonly processor: DocumentContentProcessor,
  ) {}

  onModuleInit(): void {
    // Never auto-start background polling during automated tests: tests drive processOne() deterministically
    if (process.env.NODE_ENV === 'test') {
      return;
    }

    const pollMs = Number(process.env.WORKER_POLL_MS ?? DEFAULT_POLL_INTERVAL_MS);
    this.timer = setInterval(() => {
      if (this.shuttingDown || this.inFlightTick) {
        return; // Re-entrancy guard: never stack overlapping ticks on the same instance
      }
      this.inFlightTick = this.drainAvailable().finally(() => {
        this.inFlightTick = undefined;
      });
    }, pollMs);

```

**Check this part.** export class IngestionWorkerService implements OnModuleInit, BeforeApplicationShutdown { private readonly logger = new Logger(IngestionWorkerService.name); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 11 · Allow process to exit cleanly if nothing else keeps the event loop alive.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
    // Allow process to exit cleanly if nothing else keeps the event loop alive
    this.timer.unref?.();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.inFlightTick) {
      this.logger.log('Waiting for in-flight ingestion job to finish before shutdown...');
      await this.inFlightTick;
    }
  }

```

**Check this part.** Allow process to exit cleanly if nothing else keeps the event loop alive async beforeApplicationShutdown(): Promise<void> { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 11 · * Drains runnable jobs back-to-back until the queue is empty or shutdown begins.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
  /**
   * Drains runnable jobs back-to-back until the queue is empty or shutdown begins.
   */
  private async drainAvailable(): Promise<void> {
    try {
      while (!this.shuttingDown) {
        const processed = await this.processOne();
        if (!processed) {
          break;
        }
      }
    } catch (err) {
      this.logger.error(
        JSON.stringify({
          event: 'worker_tick_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

```

**Check this part.** * Drains runnable jobs back-to-back until the queue is empty or shutdown begins. private async drainAvailable(): Promise<void> { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 11 · * Atomically claims the oldest due QUEUED document or expired PROCESSING lease.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
  /**
   * Atomically claims the oldest due QUEUED document or expired PROCESSING lease.
   * Uses FOR UPDATE SKIP LOCKED so competing workers never block or double-claim.
   */
  async claimNextJob(
    onlyDocumentId?: string,
    leaseSeconds = DEFAULT_LEASE_SECONDS,
  ): Promise<ClaimedDocumentJob | null> {
    const result = await this.db.query<ClaimedRow>(
      `UPDATE documents
       SET
         status = 'PROCESSING',
         attempts = attempts + 1,
         lease_expires_at = now() + ($2 * interval '1 second'),
         next_run_at = now() + ($2 * interval '1 second'),
         updated_at = now()
       WHERE id = (
         SELECT id
         FROM documents
         WHERE status IN ('QUEUED', 'PROCESSING')
           AND next_run_at <= now()
           AND (
             status = 'QUEUED'
             OR (status = 'PROCESSING' AND lease_expires_at <= now())
           )
           AND ($1::text IS NULL OR id = $1)
         ORDER BY next_run_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, workspace_id, object_key, mime_type, attempts`,
```

**Check this part.** * Atomically claims the oldest due QUEUED document or expired PROCESSING lease. * Uses FOR UPDATE SKIP LOCKED so competing workers never block or double-claim. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 11 · [onlyDocumentId ?? null, leaseSeconds],.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
      [onlyDocumentId ?? null, leaseSeconds],
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      id: row.id,
      workspaceId: row.workspace_id,
      objectKey: row.object_key,
      mimeType: row.mime_type,
      attempts: row.attempts,
    };
  }

```

**Check this part.** [onlyDocumentId ?? null, leaseSeconds], const row = result.rows[0]; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-job-leasing-workers-0150-practice-2" type="testing-challenge" title="Verify the failure boundary in processing.types.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/processing/processing.types.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 7 of 11 · * Attempt-fenced completion write. Returns true if committed, false if lease was lost.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
  /**
   * Attempt-fenced completion write. Returns true if committed, false if lease was lost.
   */
  async completeJobFenced(
    jobId: string,
    expectedAttempt: number,
    extracted: ExtractedDocumentContent,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE documents
       SET
         extracted_text = $3,
         page_count = $4,
         status = 'INDEXED',
         lease_expires_at = NULL,
         last_error = NULL,
         updated_at = now()
       WHERE id = $1
         AND attempts = $2
         AND status = 'PROCESSING'`,
      [jobId, expectedAttempt, extracted.text, extracted.pageCount],
    );

```

**Check this part.** * Attempt-fenced completion write. Returns true if committed, false if lease was lost. extracted: ExtractedDocumentContent, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 11 · if ((result.rowCount ?? 0) === 0) {.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
    if ((result.rowCount ?? 0) === 0) {
      this.logger.warn(
        JSON.stringify({
          event: 'worker_lease_lost_on_complete',
          documentId: jobId,
          attempt: expectedAttempt,
        }),
      );
      return false;
    }
    return true;
  }

  /**
   * Attempt-fenced retry/failure transition. Part 2 upgrades this with jittered backoff
   * and transactional dead_letter_jobs insertion.
   */
  async failJobFenced(
    job: ClaimedDocumentJob,
    errorCode: string,
    errorMessage: string,
    retryable: boolean,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
  ): Promise<boolean> {
    const shouldRetry = retryable && job.attempts < maxAttempts;

```

**Check this part.** if ((result.rowCount ?? 0) === 0) { event: 'worker_lease_lost_on_complete', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 11 · if (shouldRetry) {.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
    if (shouldRetry) {
      const backoffSeconds = 2 ** job.attempts;
      const res = await this.db.query(
        `UPDATE documents
         SET
           status = 'QUEUED',
           lease_expires_at = NULL,
           next_run_at = now() + ($3 * interval '1 second'),
           last_error = $4,
           updated_at = now()
         WHERE id = $1
           AND attempts = $2
           AND status = 'PROCESSING'`,
        [job.id, job.attempts, backoffSeconds, `${errorCode}: ${errorMessage}`],
      );
      return (res.rowCount ?? 0) === 1;
    }

```

**Check this part.** const backoffSeconds = 2 ** job.attempts; const res = await this.db.query( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 10 of 11 · const res = await this.db.query(.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
    const res = await this.db.query(
      `UPDATE documents
       SET
         status = 'FAILED',
         lease_expires_at = NULL,
         last_error = $3,
         updated_at = now()
       WHERE id = $1
         AND attempts = $2
         AND status = 'PROCESSING'`,
      [job.id, job.attempts, `${errorCode}: ${errorMessage}`],
    );
    return (res.rowCount ?? 0) === 1;
  }

  /**
   * Claims and processes at most one runnable document.
   * Returns true if a job was claimed (whether it succeeded or failed), false if queue empty.
   */
  async processOne(
    onlyDocumentId?: string,
    overrideProcessor?: DocumentContentProcessor,
  ): Promise<boolean> {
    const job = await this.claimNextJob(onlyDocumentId);
    if (!job) {
      return false;
    }

```

**Check this part.** const res = await this.db.query( AND status = 'PROCESSING'`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 11 of 11 · const runner = overrideProcessor ?? this.processor;.** Add this immediately after the preceding part in `src/processing/processing.types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0150
    const runner = overrideProcessor ?? this.processor;
    try {
      const extracted = await runner.extract(job);
      await this.completeJobFenced(job.id, job.attempts, extracted);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        JSON.stringify({
          event: 'ingestion_attempt_failed',
          documentId: job.id,
          attempt: job.attempts,
          error: message,
        }),
      );
      await this.failJobFenced(job, 'INGESTION_ERROR', message, true);
    }

    return true;
  }
}
```

**Check this part.** const runner = overrideProcessor ?? this.processor; const extracted = await runner.extract(job); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-job-leasing-workers-0150" file="src/processing/processing.types.ts" title="Complete processing.types.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/processing/ingestion-worker.service.ts
import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import {
  DOCUMENT_CONTENT_PROCESSOR,
  type ClaimedDocumentJob,
  type DocumentContentProcessor,
  type ExtractedDocumentContent,
} from './processing.types.js';

export const DEFAULT_LEASE_SECONDS = 60;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;

interface ClaimedRow {
  id: string;
  workspace_id: string;
  object_key: string | null;
  mime_type: 'application/pdf' | 'text/plain';
  attempts: number;
}

@Injectable()
export class IngestionWorkerService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly logger = new Logger(IngestionWorkerService.name);
  private timer?: NodeJS.Timeout;
  private inFlightTick?: Promise<void>;
  private shuttingDown = false;

  constructor(
    private readonly db: DatabaseService,
    @Inject(DOCUMENT_CONTENT_PROCESSOR)
    private readonly processor: DocumentContentProcessor,
  ) {}

  onModuleInit(): void {
    // Never auto-start background polling during automated tests: tests drive processOne() deterministically
    if (process.env.NODE_ENV === 'test') {
      return;
    }

    const pollMs = Number(process.env.WORKER_POLL_MS ?? DEFAULT_POLL_INTERVAL_MS);
    this.timer = setInterval(() => {
      if (this.shuttingDown || this.inFlightTick) {
        return; // Re-entrancy guard: never stack overlapping ticks on the same instance
      }
      this.inFlightTick = this.drainAvailable().finally(() => {
        this.inFlightTick = undefined;
      });
    }, pollMs);

    // Allow process to exit cleanly if nothing else keeps the event loop alive
    this.timer.unref?.();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.inFlightTick) {
      this.logger.log('Waiting for in-flight ingestion job to finish before shutdown...');
      await this.inFlightTick;
    }
  }

  /**
   * Drains runnable jobs back-to-back until the queue is empty or shutdown begins.
   */
  private async drainAvailable(): Promise<void> {
    try {
      while (!this.shuttingDown) {
        const processed = await this.processOne();
        if (!processed) {
          break;
        }
      }
    } catch (err) {
      this.logger.error(
        JSON.stringify({
          event: 'worker_tick_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  /**
   * Atomically claims the oldest due QUEUED document or expired PROCESSING lease.
   * Uses FOR UPDATE SKIP LOCKED so competing workers never block or double-claim.
   */
  async claimNextJob(
    onlyDocumentId?: string,
    leaseSeconds = DEFAULT_LEASE_SECONDS,
  ): Promise<ClaimedDocumentJob | null> {
    const result = await this.db.query<ClaimedRow>(
      `UPDATE documents
       SET
         status = 'PROCESSING',
         attempts = attempts + 1,
         lease_expires_at = now() + ($2 * interval '1 second'),
         next_run_at = now() + ($2 * interval '1 second'),
         updated_at = now()
       WHERE id = (
         SELECT id
         FROM documents
         WHERE status IN ('QUEUED', 'PROCESSING')
           AND next_run_at <= now()
           AND (
             status = 'QUEUED'
             OR (status = 'PROCESSING' AND lease_expires_at <= now())
           )
           AND ($1::text IS NULL OR id = $1)
         ORDER BY next_run_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, workspace_id, object_key, mime_type, attempts`,
      [onlyDocumentId ?? null, leaseSeconds],
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      id: row.id,
      workspaceId: row.workspace_id,
      objectKey: row.object_key,
      mimeType: row.mime_type,
      attempts: row.attempts,
    };
  }

  /**
   * Attempt-fenced completion write. Returns true if committed, false if lease was lost.
   */
  async completeJobFenced(
    jobId: string,
    expectedAttempt: number,
    extracted: ExtractedDocumentContent,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE documents
       SET
         extracted_text = $3,
         page_count = $4,
         status = 'INDEXED',
         lease_expires_at = NULL,
         last_error = NULL,
         updated_at = now()
       WHERE id = $1
         AND attempts = $2
         AND status = 'PROCESSING'`,
      [jobId, expectedAttempt, extracted.text, extracted.pageCount],
    );

    if ((result.rowCount ?? 0) === 0) {
      this.logger.warn(
        JSON.stringify({
          event: 'worker_lease_lost_on_complete',
          documentId: jobId,
          attempt: expectedAttempt,
        }),
      );
      return false;
    }
    return true;
  }

  /**
   * Attempt-fenced retry/failure transition. Part 2 upgrades this with jittered backoff
   * and transactional dead_letter_jobs insertion.
   */
  async failJobFenced(
    job: ClaimedDocumentJob,
    errorCode: string,
    errorMessage: string,
    retryable: boolean,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
  ): Promise<boolean> {
    const shouldRetry = retryable && job.attempts < maxAttempts;

    if (shouldRetry) {
      const backoffSeconds = 2 ** job.attempts;
      const res = await this.db.query(
        `UPDATE documents
         SET
           status = 'QUEUED',
           lease_expires_at = NULL,
           next_run_at = now() + ($3 * interval '1 second'),
           last_error = $4,
           updated_at = now()
         WHERE id = $1
           AND attempts = $2
           AND status = 'PROCESSING'`,
        [job.id, job.attempts, backoffSeconds, `${errorCode}: ${errorMessage}`],
      );
      return (res.rowCount ?? 0) === 1;
    }

    const res = await this.db.query(
      `UPDATE documents
       SET
         status = 'FAILED',
         lease_expires_at = NULL,
         last_error = $3,
         updated_at = now()
       WHERE id = $1
         AND attempts = $2
         AND status = 'PROCESSING'`,
      [job.id, job.attempts, `${errorCode}: ${errorMessage}`],
    );
    return (res.rowCount ?? 0) === 1;
  }

  /**
   * Claims and processes at most one runnable document.
   * Returns true if a job was claimed (whether it succeeded or failed), false if queue empty.
   */
  async processOne(
    onlyDocumentId?: string,
    overrideProcessor?: DocumentContentProcessor,
  ): Promise<boolean> {
    const job = await this.claimNextJob(onlyDocumentId);
    if (!job) {
      return false;
    }

    const runner = overrideProcessor ?? this.processor;
    try {
      const extracted = await runner.extract(job);
      await this.completeJobFenced(job.id, job.attempts, extracted);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        JSON.stringify({
          event: 'ingestion_attempt_failed',
          documentId: job.id,
          attempt: job.attempts,
          error: message,
        }),
      );
      await this.failJobFenced(job, 'INGESTION_ERROR', message, true);
    }

    return true;
  }
}
```
::::
### Line-by-Line Walkthrough of Critical Decisions

1. **`AND next_run_at <= now()` + `status IN ('QUEUED', 'PROCESSING')`**: Matches our partial index `idx_documents_runnable` exactly! PostgreSQL's planner performs an **Index Scan** on `idx_documents_runnable` rather than a full table scan.
2. **`$1::text IS NULL OR id = $1`**: Allows production workers to pass `undefined` (claiming *any* oldest due document) while integration tests can pass a specific `documentId` so parallel tests never steal each other's jobs.
3. **Why `processOne` returns `boolean`**: In production, `drainAvailable()` loops tightly while `processOne()` returns `true`—draining a 50-document burst immediately instead of waiting 1 second per document—and sleeps until the next interval once the queue returns `false`.
4. **`NODE_ENV === 'test'` guard**: Background `setInterval` loops running invisibly during Vitest suites cause flaky race conditions ("why did the document change to `INDEXED` before my assertion ran?"). Disabling the timer in tests and invoking `worker.processOne(docId)` explicitly makes every concurrency and lease-expiry test 100% deterministic.

---

## Step 4: Wire `ProcessingModule` into `AppModule`

Create `src/processing/processing.module.ts` with a temporary default processor (which we replace with real S3 + PDF extraction in Part 2):

```ts
// src/processing/processing.module.ts
import { Module } from '@nestjs/common';
import { IngestionWorkerService } from './ingestion-worker.service.js';
import {
  DOCUMENT_CONTENT_PROCESSOR,
  type DocumentContentProcessor,
} from './processing.types.js';

const placeholderProcessor: DocumentContentProcessor = {
  async extract(job) {
    return {
      text: `Placeholder extracted content for ${job.objectKey ?? job.id}`,
      pageCount: 1,
    };
  },
};

@Module({
  providers: [
    {
      provide: DOCUMENT_CONTENT_PROCESSOR,
      useValue: placeholderProcessor,
    },
    IngestionWorkerService,
  ],
  exports: [IngestionWorkerService],
})
export class ProcessingModule {}
```

Register `ProcessingModule` inside `src/app.module.ts`:

```ts
// src/app.module.ts (add ProcessingModule to imports array)
import { Module } from '@nestjs/common';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { AuthModule } from './auth/auth.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { ProcessingModule } from './processing/processing.module.js';

@Module({
  imports: [
    DatabaseModule,
    HealthModule,
    AuthModule,
    DocumentsModule,
    ProcessingModule,
  ],
})
export class AppModule {}
```

---

## Step 5: Automated Integration Tests for Concurrency, Lease Recovery, and Fencing

Create `test/ingestion-leasing.e2e.spec.ts` to prove every distributed concurrency guarantee against real PostgreSQL 17:

**Build `test/ingestion-leasing.e2e.spec.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · test/ingestion-leasing.e2e.spec.ts.** Add this immediately after the preceding part in `test/ingestion-leasing.e2e.spec.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0483
// test/ingestion-leasing.e2e.spec.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { DatabaseService } from '../src/database/database.service.js';
import { IngestionWorkerService } from '../src/processing/ingestion-worker.service.js';

describe('DocuFlow Milestone 6 (Part 1): Job Leasing, SKIP LOCKED, and Fencing', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let worker: IngestionWorkerService;
  const workspaceId = `ws_lease_${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    db = app.get(DatabaseService);
    worker = app.get(IngestionWorkerService);

```

**Check this part.** test/ingestion-leasing.e2e.spec.ts import { randomUUID } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-job-leasing-workers-0483-practice-1" type="testing-challenge" title="Verify the failure boundary in ingestion-leasing.e2e.spec.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/ingestion-leasing.e2e.spec.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · await db.query(.** Add this immediately after the preceding part in `test/ingestion-leasing.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0483
    await db.query(
      `INSERT INTO workspaces (id, name) VALUES ($1, $2)`,
      [workspaceId, 'Leasing Test Workspace'],
    );
  });

  afterAll(async () => {
    await db.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
    await app.close();
  });

  async function seedQueuedDocument(title: string): Promise<string> {
    const docId = `doc_${randomUUID().slice(0, 12)}`;
    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, object_key, byte_size, next_run_at)
       VALUES ($1, $2, $3, 'text/plain', 'QUEUED', $4, 128, now())`,
      [docId, workspaceId, title, `workspaces/${workspaceId}/${docId}`],
    );
    return docId;
  }

  it('prevents competing workers from double-processing the same document', async () => {
    const docId = await seedQueuedDocument('Competing Workers Doc');
    let extractCalls = 0;

```

**Check this part.** `INSERT INTO workspaces (id, name) VALUES ($1, $2)`, [workspaceId, 'Leasing Test Workspace'], Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · const slowProcessor = {.** Add this immediately after the preceding part in `test/ingestion-leasing.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0483
    const slowProcessor = {
      async extract() {
        extractCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return { text: 'Processed exactly once', pageCount: 1 };
      },
    };

    const results = await Promise.all([
      worker.processOne(docId, slowProcessor),
      worker.processOne(docId, slowProcessor),
      worker.processOne(docId, slowProcessor),
    ]);

    // Exactly one worker claimed and processed the document; the other two saw nothing
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(extractCalls).toBe(1);

    const row = (
      await db.query(
        `SELECT status, attempts, extracted_text, page_count, lease_expires_at
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

```

**Check this part.** await new Promise((r) => setTimeout(r, 40)); return { text: 'Processed exactly once', pageCount: 1 }; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · expect(row.status).toBe('INDEXED');.** Add this immediately after the preceding part in `test/ingestion-leasing.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0483
    expect(row.status).toBe('INDEXED');
    expect(row.attempts).toBe(1);
    expect(row.extracted_text).toBe('Processed exactly once');
    expect(row.page_count).toBe(1);
    expect(row.lease_expires_at).toBeNull();

    // Re-running on an already INDEXED document is a clean no-op
    expect(await worker.processOne(docId, slowProcessor)).toBe(false);
  });

  it('reclaims expired PROCESSING leases and fences out stale zombie workers', async () => {
    const docId = await seedQueuedDocument('Expired Lease Fencing Doc');

    // 1. Worker A claims attempt 1
    const claimA = await worker.claimNextJob(docId, 60);
    expect(claimA).not.toBeNull();
    expect(claimA?.attempts).toBe(1);

    // 2. While lease is still active, Worker B cannot steal it
    expect(await worker.claimNextJob(docId, 60)).toBeNull();

    // 3. Simulate 60 seconds passing (lease expires while Worker A is frozen)
    await db.query(
      `UPDATE documents
       SET lease_expires_at = now() - interval '2 seconds',
           next_run_at = now() - interval '2 seconds'
       WHERE id = $1`,
      [docId],
    );

```

**Check this part.** expect(row.status).toBe('INDEXED'); expect(row.attempts).toBe(1); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-job-leasing-workers-0483-practice-2" type="testing-challenge" title="Verify the failure boundary in ingestion-leasing.e2e.spec.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/ingestion-leasing.e2e.spec.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · 4. Worker B reclaims the expired lease as attempt 2.** Add this immediately after the preceding part in `test/ingestion-leasing.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0483
    // 4. Worker B reclaims the expired lease as attempt 2
    const claimB = await worker.claimNextJob(docId, 60);
    expect(claimB).not.toBeNull();
    expect(claimB?.attempts).toBe(2);

    // 5. Worker A wakes up and attempts a stale failure write -> FENCED OUT!
    const staleWriteApplied = await worker.failJobFenced(
      claimA!,
      'STALE_TIMEOUT',
      'Worker A stalled past lease',
      false,
    );
    expect(staleWriteApplied).toBe(false);

    // 6. Worker B commits its valid completion -> SUCCEEDS!
    const freshWriteApplied = await worker.completeJobFenced(claimB!.id, claimB!.attempts, {
      text: 'Authoritative Worker B Extraction',
      pageCount: 2,
    });
    expect(freshWriteApplied).toBe(true);

    // 7. Even a late stale completion from Worker A is fenced out
    const lateCompleteApplied = await worker.completeJobFenced(claimA!.id, claimA!.attempts, {
      text: 'Corrupted Stale Output',
      pageCount: 99,
    });
    expect(lateCompleteApplied).toBe(false);

```

**Check this part.** 4. Worker B reclaims the expired lease as attempt 2 const claimB = await worker.claimNextJob(docId, 60); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · const row = (.** Add this immediately after the preceding part in `test/ingestion-leasing.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-job-leasing-workers-0483
    const row = (
      await db.query(
        `SELECT status, attempts, extracted_text, page_count, last_error
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

    expect(row.status).toBe('INDEXED');
    expect(row.attempts).toBe(2);
    expect(row.extracted_text).toBe('Authoritative Worker B Extraction');
    expect(row.page_count).toBe(2);
    expect(row.last_error).toBeNull();
  });
});
```

**Check this part.** `SELECT status, attempts, extracted_text, page_count, last_error FROM documents WHERE id = $1`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-job-leasing-workers-0483" file="test/ingestion-leasing.e2e.spec.ts" title="Complete ingestion-leasing.e2e.spec.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/ingestion-leasing.e2e.spec.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { DatabaseService } from '../src/database/database.service.js';
import { IngestionWorkerService } from '../src/processing/ingestion-worker.service.js';

describe('DocuFlow Milestone 6 (Part 1): Job Leasing, SKIP LOCKED, and Fencing', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let worker: IngestionWorkerService;
  const workspaceId = `ws_lease_${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    db = app.get(DatabaseService);
    worker = app.get(IngestionWorkerService);

    await db.query(
      `INSERT INTO workspaces (id, name) VALUES ($1, $2)`,
      [workspaceId, 'Leasing Test Workspace'],
    );
  });

  afterAll(async () => {
    await db.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
    await app.close();
  });

  async function seedQueuedDocument(title: string): Promise<string> {
    const docId = `doc_${randomUUID().slice(0, 12)}`;
    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, object_key, byte_size, next_run_at)
       VALUES ($1, $2, $3, 'text/plain', 'QUEUED', $4, 128, now())`,
      [docId, workspaceId, title, `workspaces/${workspaceId}/${docId}`],
    );
    return docId;
  }

  it('prevents competing workers from double-processing the same document', async () => {
    const docId = await seedQueuedDocument('Competing Workers Doc');
    let extractCalls = 0;

    const slowProcessor = {
      async extract() {
        extractCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return { text: 'Processed exactly once', pageCount: 1 };
      },
    };

    const results = await Promise.all([
      worker.processOne(docId, slowProcessor),
      worker.processOne(docId, slowProcessor),
      worker.processOne(docId, slowProcessor),
    ]);

    // Exactly one worker claimed and processed the document; the other two saw nothing
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(extractCalls).toBe(1);

    const row = (
      await db.query(
        `SELECT status, attempts, extracted_text, page_count, lease_expires_at
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

    expect(row.status).toBe('INDEXED');
    expect(row.attempts).toBe(1);
    expect(row.extracted_text).toBe('Processed exactly once');
    expect(row.page_count).toBe(1);
    expect(row.lease_expires_at).toBeNull();

    // Re-running on an already INDEXED document is a clean no-op
    expect(await worker.processOne(docId, slowProcessor)).toBe(false);
  });

  it('reclaims expired PROCESSING leases and fences out stale zombie workers', async () => {
    const docId = await seedQueuedDocument('Expired Lease Fencing Doc');

    // 1. Worker A claims attempt 1
    const claimA = await worker.claimNextJob(docId, 60);
    expect(claimA).not.toBeNull();
    expect(claimA?.attempts).toBe(1);

    // 2. While lease is still active, Worker B cannot steal it
    expect(await worker.claimNextJob(docId, 60)).toBeNull();

    // 3. Simulate 60 seconds passing (lease expires while Worker A is frozen)
    await db.query(
      `UPDATE documents
       SET lease_expires_at = now() - interval '2 seconds',
           next_run_at = now() - interval '2 seconds'
       WHERE id = $1`,
      [docId],
    );

    // 4. Worker B reclaims the expired lease as attempt 2
    const claimB = await worker.claimNextJob(docId, 60);
    expect(claimB).not.toBeNull();
    expect(claimB?.attempts).toBe(2);

    // 5. Worker A wakes up and attempts a stale failure write -> FENCED OUT!
    const staleWriteApplied = await worker.failJobFenced(
      claimA!,
      'STALE_TIMEOUT',
      'Worker A stalled past lease',
      false,
    );
    expect(staleWriteApplied).toBe(false);

    // 6. Worker B commits its valid completion -> SUCCEEDS!
    const freshWriteApplied = await worker.completeJobFenced(claimB!.id, claimB!.attempts, {
      text: 'Authoritative Worker B Extraction',
      pageCount: 2,
    });
    expect(freshWriteApplied).toBe(true);

    // 7. Even a late stale completion from Worker A is fenced out
    const lateCompleteApplied = await worker.completeJobFenced(claimA!.id, claimA!.attempts, {
      text: 'Corrupted Stale Output',
      pageCount: 99,
    });
    expect(lateCompleteApplied).toBe(false);

    const row = (
      await db.query(
        `SELECT status, attempts, extracted_text, page_count, last_error
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

    expect(row.status).toBe('INDEXED');
    expect(row.attempts).toBe(2);
    expect(row.extracted_text).toBe('Authoritative Worker B Extraction');
    expect(row.page_count).toBe(2);
    expect(row.last_error).toBeNull();
  });
});
```
::::
Run the test suite:

```bash
export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
npx vitest run test/ingestion-leasing.e2e.spec.ts
```

Expected output:

```text
 ✓ test/ingestion-leasing.e2e.spec.ts (2 tests) 185ms
   ✓ DocuFlow Milestone 6 (Part 1): Job Leasing, SKIP LOCKED, and Fencing (2)
     ✓ prevents competing workers from double-processing the same document
     ✓ reclaims expired PROCESSING leases and fences out stale zombie workers

 Test Files  1 passed (1)
      Tests  2 passed (2)
```

Verify the query plan uses your partial index with `psql`:

```bash
docker compose exec db psql -U postgres -d docuflow -c \
  "EXPLAIN SELECT id FROM documents WHERE status IN ('QUEUED','PROCESSING') AND next_run_at <= now() ORDER BY next_run_at ASC, id ASC LIMIT 1 FOR UPDATE SKIP LOCKED;"
```

Once the table has sufficient rows (or with `SET enable_seqscan = off`), PostgreSQL plans an `Index Scan using idx_documents_runnable on documents` inside a `LockRows` node.

---

## Troubleshooting and Debugging Guide

- **Error: `column "next_run_at" does not exist`**: You forgot to run `npm run db:migrate` after creating `004_processing_pipeline.sql`. Run `npm run db:migrate` and verify `schema_migrations` lists `004_processing_pipeline.sql`.
- **Test hangs and never exits after Vitest finishes**: Check two places: (1) ensure `process.env.NODE_ENV = 'test'` is set *before* `app.init()` so the `setInterval` polling timer is not started, and (2) ensure `afterAll` calls `await app.close()` so `DatabaseService.onApplicationShutdown()` closes the `pg.Pool`.
- **`Promise.all([worker.processOne(...), worker.processOne(...)])` returns `[true, true]`**: Verify your `WHERE` clause in `claimNextJob` sets `lease_expires_at = now() + ($2 * interval '1 second')` *and* `next_run_at = now() + ($2 * interval '1 second')` AND includes `FOR UPDATE SKIP LOCKED`. If `leaseSeconds` is `0`, the row is immediately reclaimable.

---

## Independent Implementation Challenges

1. **Multi-Job Parallel Claim Test**: Seed 10 `QUEUED` documents in the same workspace and launch 10 concurrent `worker.processOne()` calls (without passing `onlyDocumentId`). Assert that all 10 documents reach `INDEXED` in parallel with `attempts = 1` and zero duplicate processing.
2. **Graceful Shutdown Drain Test**: Start a slow 200 ms job via `worker.processOne()`, trigger `beforeApplicationShutdown()`, and verify that the shutdown hook waits for the active job to finish rather than severing the database pool mid-write.

---

## Acceptance Criteria Checklist

- [ ] `migrations/004_processing_pipeline.sql` applies cleanly and creates `attempts`, `next_run_at`, `lease_expires_at`, `extracted_text`, `page_count`, `last_error`, `idx_documents_runnable`, and `dead_letter_jobs`.
- [ ] `IngestionWorkerService.claimNextJob` uses `FOR UPDATE SKIP LOCKED` inside an atomic `UPDATE ... RETURNING` query with a 60-second lease.
- [ ] `completeJobFenced` and `failJobFenced` enforce `WHERE id = $1 AND attempts = $2 AND status = 'PROCESSING'`.
- [ ] Polling timer is suppressed when `NODE_ENV === 'test'` and drains active work in `beforeApplicationShutdown()`.
- [ ] `test/ingestion-leasing.e2e.spec.ts` passes cleanly proving no double-claiming, expired-lease recovery, and stale-write rejection.

---

## References and Further Reading

- [PostgreSQL Documentation: Explicit Locking (`SKIP LOCKED`)](https://www.postgresql.org/docs/current/explicit-locking.html)
- [NestJS Documentation: Lifecycle Events (`OnModuleInit` and `BeforeApplicationShutdown`)](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [PostgreSQL Documentation: Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
