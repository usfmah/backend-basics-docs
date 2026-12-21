## What We Are Building in This Lesson & Why

**Where We Left Off:** In Lesson 24, `POST /api/v1/workspaces/:workspaceId/documents/:id/enqueue` updated a document's status to `QUEUED` and inserted an `ingestion_jobs` row in PostgreSQL. In Lesson 26, you added Redis to DocuFlow. Right now, though, **nothing is actually picking up and processing those queued documents!**

Why not just parse PDFs and compute SHA-256 checksums right inside the HTTP request? Because processing a big file can take 10–30 seconds—doing that synchronously would tie up your web server and cause browsers to time out.

In [Lesson 27 — Concepts](/lesson/27-concepts), Sriniously explained the **producer -> broker -> consumer** architecture, **acknowledgements (ACKs)**, **exponential backoff retries**, **Dead-Letter Queues (DLQs)**, and **idempotent workers**.

Today, you will wire **BullMQ** (powered by your existing **Redis** container!) into DocuFlow to build a real asynchronous background processing pipeline. If you have never used a message queue or BullMQ before, don't worry—we will walk through every piece in plain English:

1. Register a dedicated `document-ingestion` BullMQ queue in NestJS.
2. Push a background job onto the queue when a document is enqueued so the HTTP endpoint replies immediately with **`202 Accepted`**.
3. Build an **idempotent `DocumentIngestionProcessor` (worker)** that extracts text + a SHA-256 checksum and atomically updates PostgreSQL (`QUEUED -> PROCESSING -> INDEXED`).
4. Configure **exponential backoff retries** (`attempts: 3`, `delay: 2000`) and expose a tenant-scoped endpoint to inspect failed jobs (**DLQ**).

> [!IMPORTANT]
> **Stay on Schedule:** Do **not** add Elasticsearch yet! Today your worker saves extracted text and checksums into PostgreSQL; in Lesson 30, you will plug Elasticsearch right into this same worker.

---

## Plain-English Primer: BullMQ (Producer, Broker, Consumer & DLQ)

If you have never used **BullMQ** before, picture a busy coffee shop:

1. **Producer (`@InjectQueue('document-ingestion')`) = The Cashier:** Your NestJS API endpoint. When a customer orders a document to be processed, the cashier pins a ticket to the rail (`queue.add(...)`) and immediately hands back a receipt (`202 Accepted`) in under 50 ms so the line keeps moving!
2. **Broker (Redis) = The Ticket Rail:** Your existing Redis container from Lesson 26! BullMQ uses Redis behind the scenes to hold waiting jobs, delayed retry timers, and failed jobs.
3. **Consumer / Worker (`@Processor('document-ingestion')` extending `WorkerHost`) = The Barista:** A background class that watches the ticket rail, grabs jobs one by one, runs `process(job)`, and automatically sends an **ACK** (marks the job complete) when `process()` succeeds.
4. **Exponential Backoff & Dead-Letter Queue (DLQ):** What if a job hits a temporary glitch? Instead of giving up—or hammering the system 100 times in 1 second—BullMQ retries with **exponential backoff** (wait ~2 seconds, then ~4 seconds). If all 3 attempts fail, BullMQ moves the job into its **failed set (DLQ)** so you can inspect why it broke and replay it later.
5. **Idempotency:** A fancy word for a simple safety rule: *"Running the exact same job twice must produce the same safe result as running it once."* Our worker checks PostgreSQL first—if a document is already `INDEXED`, it exits cleanly without duplicating work.

> [!TIP]
> **Read the Official Docs (5–10 minutes):** Bookmark and skim these official guides before you start coding:
> - [BullMQ Official Documentation](https://docs.bullmq.io/) — How Queues, Workers, and Job Lifecycles work.
> - [NestJS Queues Technique (`@nestjs/bullmq`)](https://docs.nestjs.com/techniques/queues) — How `@InjectQueue()` and `@Processor()` wire into NestJS.
> - [BullMQ Retrying Failing Jobs](https://docs.bullmq.io/guide/retrying-failing-jobs) — How `attempts`, exponential `backoff`, and failed sets (DLQ) work.

---

## Requirements & Expected Behavior

Your BullMQ background pipeline in `docuflow/` must satisfy all five requirements:

| Requirement | Expected Behavior |
|---|---|
| **Non-Blocking Enqueue (`202`)** | `POST /api/v1/workspaces/:workspaceId/documents/:id/enqueue` commits PostgreSQL (`QUEUED` + `ingestion_jobs` row), pushes a job to `document-ingestion`, and returns **`202 Accepted`** in < 50 ms. |
| **Retries & DLQ Config** | Jobs use deterministic `jobId`, `attempts: 3`, `backoff: { type: 'exponential', delay: 2000 }`, `removeOnComplete: 100`, and `removeOnFail: false` (keeping failed jobs in the DLQ). |
| **Idempotent Worker** | `DocumentIngestionProcessor` checks the document's status in Postgres first; if it is already `INDEXED`, it logs a message and returns cleanly as a no-op. |
| **Atomic DB Completion** | Worker sets `PROCESSING`, computes extracted text + `sha256` checksum, and atomically updates `documents` (`INDEXED` + `metadata`) and `ingestion_jobs` (`COMPLETED`) in one Postgres transaction. |
| **Final Failure & DLQ Route** | On final failure (all 3 attempts exhausted), `@OnWorkerEvent('failed')` marks `documents.status = 'FAILED'` and records `error_message`; `GET /api/v1/workspaces/:workspaceId/ingestion-jobs/failed` lists failed jobs for that workspace only. |

---

## Step-by-Step Implementation Guidance

### Step 1 — Install BullMQ & Register the `document-ingestion` Queue

Install BullMQ and its official NestJS integration (Redis is already running from Lesson 26!):

```bash
npm install @nestjs/bullmq bullmq
```

In `src/app.module.ts`, connect BullMQ to your local Redis container:

```typescript
import { BullModule } from '@nestjs/bullmq';

// Inside @Module({ imports: [...] })
BullModule.forRoot({
  connection: {
    host: process.env.REDIS_HOST ?? 'localhost',
    port: Number(process.env.REDIS_PORT ?? 6379),
  },
}),
```

Then inside `src/documents/documents.module.ts`, register the queue and add your processor (which we will create in Step 3) to `providers`:

```typescript
BullModule.registerQueue({
  name: 'document-ingestion',
}),
```

### Step 2 — Define the Job Payload & Enqueue from `DocumentsService`

Create `src/documents/queues/ingestion.types.ts` so both the producer and worker share one strict TypeScript contract:

```typescript
export const DOCUMENT_INGESTION_QUEUE = 'document-ingestion';
export const EXTRACT_DOCUMENT_JOB = 'extract-document';

export interface ExtractDocumentJobPayload {
  documentId: string;
  workspaceId: string;
  ingestionJobId: string;
  simulateTransientFailure?: boolean; // Handy for testing retries locally!
}
```

In `DocumentsService`, inject the queue via `@InjectQueue(DOCUMENT_INGESTION_QUEUE) private readonly ingestionQueue: Queue<ExtractDocumentJobPayload>`. Right **after** your Lesson 24 PostgreSQL transaction commits, push the job to Redis:

```typescript
await this.ingestionQueue.add(
  EXTRACT_DOCUMENT_JOB,
  {
    documentId: doc.id,
    workspaceId: doc.workspaceId,
    ingestionJobId: jobRow.id,
    simulateTransientFailure: dto?.simulateTransientFailure,
  },
  {
    jobId: `ingest:${doc.id}:${jobRow.id}`, // Deterministic ID prevents duplicate jobs
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: false, // Keep in failed set (DLQ) so we can inspect & replay
  },
);
```

Update your enqueue controller method to return `@HttpCode(HttpStatus.ACCEPTED)` (`202 Accepted`)!

### Step 3 — Worked Example (Line-by-Line): Build `DocumentIngestionProcessor`

Let's walk through the complete worker class together. Create `src/documents/queues/document-ingestion.processor.ts`:

```typescript
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { DocumentEntity, DocumentStatus } from '../entities/document.entity';
import { IngestionJobEntity } from '../entities/ingestion-job.entity';
import { DOCUMENT_INGESTION_QUEUE, ExtractDocumentJobPayload } from './ingestion.types';

@Processor(DOCUMENT_INGESTION_QUEUE, { concurrency: 5 })
export class DocumentIngestionProcessor extends WorkerHost {
  private readonly logger = new Logger(DocumentIngestionProcessor.name);

  constructor(private readonly dataSource: DataSource) {
    super();
  }

  async process(job: Job<ExtractDocumentJobPayload>): Promise<void> {
    const { documentId, workspaceId, ingestionJobId, simulateTransientFailure } = job.data;
    this.logger.log(
      `Processing job ${job.id} (attempt ${job.attemptsMade + 1}) for doc ${documentId}`,
    );

    // 1. Load document & enforce idempotency
    const doc = await this.dataSource.getRepository(DocumentEntity).findOneBy({
      id: documentId,
      workspaceId,
    });
    if (!doc) {
      throw new Error(`Document ${documentId} not found in workspace ${workspaceId}`);
    }
    if (doc.status === DocumentStatus.INDEXED) {
      this.logger.log(`Document ${documentId} already INDEXED — skipping duplicate job.`);
      return;
    }

    await this.dataSource.getRepository(DocumentEntity).update(
      { id: documentId },
      { status: DocumentStatus.PROCESSING },
    );

    // 2. Optional test hook so you can watch exponential backoff retries live
    if (simulateTransientFailure && job.attemptsMade < 2) {
      throw new Error('Simulated transient extraction timeout');
    }

    // 3. Extract text & compute SHA-256 checksum (replaced by real S3 stream in Lesson 48)
    const extractedText = `Extracted content for ${doc.title} (${doc.mimeType})`;
    const sha256 = createHash('sha256').update(extractedText).digest('hex');

    // 4. Atomic PostgreSQL commit: mark INDEXED + update ingestion_jobs
    await this.dataSource.transaction(async (manager) => {
      await manager.update(DocumentEntity, { id: documentId }, {
        status: DocumentStatus.INDEXED,
        metadata: {
          ...doc.metadata,
          sha256,
          extractedWordCount: extractedText.split(/\s+/).length,
          extractedText,
        },
      });
      await manager.update(IngestionJobEntity, { id: ingestionJobId }, {
        status: 'COMPLETED',
        attemptCount: job.attemptsMade + 1,
        errorMessage: null,
      });
    });
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<ExtractDocumentJobPayload> | undefined, err: Error): Promise<void> {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    const isFinalFailure = job.attemptsMade >= maxAttempts;

    await this.dataSource.getRepository(IngestionJobEntity).update(
      { id: job.data.ingestionJobId },
      {
        status: isFinalFailure ? 'FAILED' : 'RETRYING',
        attemptCount: job.attemptsMade,
        errorMessage: err.message,
      },
    );

    if (isFinalFailure) {
      await this.dataSource.getRepository(DocumentEntity).update(
        { id: job.data.documentId },
        { status: DocumentStatus.FAILED },
      );
      this.logger.error(
        `Job ${job.id} moved to DLQ after ${job.attemptsMade} attempts: ${err.message}`,
      );
    }
  }
}
```

**What each piece does (line by line):**
- `@Processor(DOCUMENT_INGESTION_QUEUE, { concurrency: 5 })`: Tells NestJS to listen to the `document-ingestion` queue in Redis and process up to 5 documents at the same time.
- `if (doc.status === DocumentStatus.INDEXED) return;`: Our **idempotency guard**. Even if a job gets delivered twice after a crash, we never overwrite or re-process an already-indexed document.
- `simulateTransientFailure && job.attemptsMade < 2`: Lets you fail attempts 1 and 2 on purpose so you can watch BullMQ wait ~2s, then ~4s, and succeed on attempt 3!
- `this.dataSource.transaction(...)`: Updates `documents` and `ingestion_jobs` together so they never drift out of sync.
- `@OnWorkerEvent('failed')`: Fires every time `process()` throws an error. It marks the job `RETRYING` on intermediate attempts, and only flips the document to `FAILED` once all 3 attempts are exhausted.

### Step 4 — Now Your Turn: Expose the Failed-Job (DLQ) Inspection Endpoint

Add a new route `GET /api/v1/workspaces/:workspaceId/ingestion-jobs/failed` (restricted to workspace `owner` / `editor` roles):
1. Call `const failedJobs = await this.ingestionQueue.getFailed(0, 50);`.
2. **Enforce tenant isolation:** Filter strictly to `job.data.workspaceId === workspaceId` so Acme Legal never sees Globex Finance's failed jobs!
3. Return a clean array containing `{ id: job.id, documentId: job.data.documentId, attemptsMade: job.attemptsMade, failedReason: job.failedReason }`.

---

## Exercises & Independent Challenges

### Exercise 1 — Add a Failed-Job Replay Endpoint
Implement `POST /api/v1/workspaces/:workspaceId/ingestion-jobs/:bullJobId/retry`:
1. Look up the job with `await this.ingestionQueue.getJob(bullJobId)`.
2. Verify it exists and belongs to `:workspaceId` (return `404` otherwise!).
3. Update the document's status in Postgres from `FAILED` back to `QUEUED`, and call `await job.retry()`.

### Exercise 2 — Add a Recurring Maintenance Cron Job (Sriniously's Pattern #2)
Register a repeatable BullMQ job (`repeat: { pattern: '0 3 * * *' }`) that queries PostgreSQL for stale documents stuck in `PENDING_UPLOAD` for more than 24 hours and logs a summary count.

---

## Testing & Verification Instructions

Run these commands against your live DocuFlow server:

```bash
# 1. Enqueue a document (expect 202 Accepted immediately in < 50 ms!)
curl -i -X POST http://localhost:3000/api/v1/workspaces/<workspace-uuid>/documents/<doc-uuid>/enqueue
# Expected: HTTP/1.1 202 Accepted

# 2. Wait 1 second, then fetch the document:
curl -i http://localhost:3000/api/v1/workspaces/<workspace-uuid>/documents/<doc-uuid>
# Expected: status === "INDEXED" and metadata.sha256 + metadata.extractedWordCount populated!

# 3. Test exponential backoff retries (fails attempt 1 & 2, succeeds on attempt 3):
curl -i -X POST http://localhost:3000/api/v1/workspaces/<workspace-uuid>/documents/<doc-uuid-2>/enqueue \
  -H "Content-Type: application/json" \
  -d '{"simulateTransientFailure":true}'
# Watch NestJS logs: attempt 1 fails immediately, attempt 2 waits ~2s, attempt 3 waits ~4s and succeeds!

# 4. Inspect live BullMQ keys stored inside Redis:
docker exec -it docuflow-redis redis-cli KEYS "bull:document-ingestion:*"

# 5. Force a permanent failure (all 3 attempts throw) and check the DLQ endpoint:
curl -i http://localhost:3000/api/v1/workspaces/<workspace-uuid>/ingestion-jobs/failed
# Expected: 200 OK listing the failed job with attemptsMade: 3 and failedReason.
```

---

## Acceptance Criteria

- [ ] `@nestjs/bullmq` and `bullmq` are wired to my Redis container with a dedicated `document-ingestion` queue.
- [ ] `POST .../documents/:id/enqueue` returns `202 Accepted` immediately without blocking on extraction work.
- [ ] `DocumentIngestionProcessor` processes jobs asynchronously, enforces idempotency (skipping already-`INDEXED` documents), and updates `documents` + `ingestion_jobs` atomically in a PostgreSQL transaction.
- [ ] Exponential backoff (`attempts: 3`, `delay: 2000`) is configured and verified in server logs on simulated failures.
- [ ] Exhausted jobs transition the document to `FAILED`, stay in BullMQ's failed set (DLQ), and are inspectable via `GET .../ingestion-jobs/failed` (scoped by `workspaceId`).
- [ ] I skimmed the [BullMQ Docs](https://docs.bullmq.io/) and [NestJS Queues Docs](https://docs.nestjs.com/techniques/queues), and committed my work.
