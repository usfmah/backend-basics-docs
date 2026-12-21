## Lab Objective: Experiencing Redis + BullMQ Firsthand

In [DocuFlow Milestone 6: Durable Job Scheduling, Leasing, and Crash Recovery](/lesson/docuflow-job-leasing-workers) and [DocuFlow Milestone 6: Real PDF and Text Extraction, Retries, and DLQ Handling](/lesson/docuflow-pdf-extraction-pipeline), we built a rock-solid, ACID-transactional job queue directly on PostgreSQL 17 using `FOR UPDATE SKIP LOCKED`.

Good backend engineers never treat one tool as a religion. To know *when* a dedicated Redis queue like **BullMQ** beats PostgreSQL—and what operational trade-offs you inherit when you adopt it—you need to build, run, observe, and test a real BullMQ pipeline yourself.

In this standalone **Architecture Comparison Lab**, you will build an isolated TypeScript + Node.js 24 project in `labs/bullmq-worker/` (outside `docuflow/` so your main capstone repository stays clean) featuring:

1. A dedicated **Redis 7** instance configured correctly for job queues (`--maxmemory-policy noeviction --appendonly yes`).
2. A BullMQ **Producer** (`Queue`) with exponential backoff, bounded job retention (`removeOnComplete` / `removeOnFail`), and deduplicated job IDs.
3. A BullMQ **Worker** with explicit concurrency, `lockDuration`, `stalledInterval`, `maxStalledCount`, permanent poison-pill quarantine (`UnrecoverableError`), live **`QueueEvents`** observability, and clean `SIGTERM`/`SIGINT` graceful shutdown.
4. A **DLQ Inspector & Replay CLI** reading failed jobs directly from Redis and re-enqueuing fixed jobs.
5. An automated **Vitest** suite verifying every lifecycle transition against live Redis 7, followed by a rigorous engineering comparison matrix against PostgreSQL `SKIP LOCKED`.

### Conceptual Prerequisites

Review [Redis-Backed Queues, BullMQ Internals, Concurrency, and Crash Recovery](/lesson/redis-queues-bullmq-architecture) before running this lab.

---

## Architecture and Directory Structure

```mermaid
flowchart LR
    Prod["src/producer.ts (BullMQ Queue)"] -->|Lua addJob| Redis["Redis 7 (127.0.0.1:56379, noeviction + AOF)"]
    Redis -->|BZPOPMIN + Lua moveToActive| Worker["src/worker.ts (BullMQ Worker, concurrency: 4)"]
    Redis -->|XREAD bull:doc-ingest:events| Events["QueueEvents Observer (live lifecycle logs)"]
    Worker -->|Permanent Poison Pill: UnrecoverableError| Failed["Redis ZSET: bull:doc-ingest:failed (DLQ)"]
    Worker -->|Transient Error: Exponential Backoff| Delayed["Redis ZSET: bull:doc-ingest:delayed"]
    Delayed -->|Backoff elapsed| Redis
    DlqCli["src/inspect-dlq.ts (Inspect & Replay)"] --> Failed
```

Directory structure inside your new `labs/bullmq-worker/` directory:

```text
labs/bullmq-worker/
├── compose.yaml                  (Redis 7 configured for durable queues: noeviction + AOF)
├── package.json                  (ESM + TypeScript + bullmq + ioredis + vitest)
├── tsconfig.json                 (NodeNext ESM TypeScript config)
├── src/
│   ├── connection.ts             (shared Redis connection factories for Producer vs Worker)
│   ├── types.ts                  (typed job payloads and extraction results)
│   ├── producer.ts               (enqueues normal, flaky, and poison-pill document jobs)
│   ├── worker.ts                 (BullMQ Worker + QueueEvents + graceful SIGTERM drain)
│   └── inspect-dlq.ts            (lists failed jobs from Redis DLQ and optionally replays them)
└── test/
    └── bullmq-worker.spec.ts     (automated integration test suite against Redis 7)
```

---

## Step 1: Initialize the Standalone Project and Redis 7 Container

Create the directory and files outside `docuflow/`:

```bash
mkdir -p labs/bullmq-worker/src labs/bullmq-worker/test
cd labs/bullmq-worker
```

Create `labs/bullmq-worker/package.json`:

```json
{
  "name": "lab-bullmq-worker",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc --noEmit",
    "worker": "tsx src/worker.ts",
    "enqueue": "tsx src/producer.ts",
    "dlq": "tsx src/inspect-dlq.ts",
    "test": "vitest run"
  },
  "dependencies": {
    "bullmq": "^5.34.0",
    "ioredis": "^5.4.2"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "tsx": "^4.19.2",
    "typescript": "^5.7.3",
    "vitest": "^3.0.5"
  }
}
```

Create `labs/bullmq-worker/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "noUncheckedIndexedAccess": true,
    "outDir": "dist"
  },
  "include": ["src", "test"]
}
```

Create `labs/bullmq-worker/compose.yaml`:

```yaml
services:
  redis:
    image: redis:7-alpine
    command:
      - redis-server
      - --appendonly
      - "yes"
      - --appendfsync
      - everysec
      - --maxmemory
      - 256mb
      - --maxmemory-policy
      - noeviction
    ports:
      - "127.0.0.1:56379:6379"
    volumes:
      - redis_queue_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 2s
      timeout: 3s
      retries: 15

volumes:
  redis_queue_data:
```

Install dependencies and boot Redis 7:

```bash
npm install
docker compose up -d --wait redis
```

Notice the Redis flags in `compose.yaml`: **`--maxmemory-policy noeviction`** guarantees Redis will never silently delete BullMQ job Hashes or lock keys under memory pressure, and **`--appendonly yes --appendfsync everysec`** limits crash data loss to at most ~1 second.

---

## Step 2: Configure Redis Connections and Job Types

Create `labs/bullmq-worker/src/connection.ts`:

```ts
// labs/bullmq-worker/src/connection.ts
import type { ConnectionOptions } from 'bullmq';

const REDIS_HOST = process.env.REDIS_HOST ?? '127.0.0.1';
const REDIS_PORT = Number(process.env.REDIS_PORT ?? 56379);

/**
 * Producers (API servers) should fail fast if Redis is unreachable so HTTP requests
 * don't hang forever waiting on an offline command queue.
 */
export function createProducerConnectionOptions(): ConnectionOptions {
  return {
    host: REDIS_HOST,
    port: REDIS_PORT,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 2,
    connectTimeout: 2_000,
  };
}

/**
 * Workers use blocking Redis commands (BZPOPMIN). BullMQ strictly requires
 * maxRetriesPerRequest: null so blocking connections survive transient reconnects.
 */
export function createWorkerConnectionOptions(): ConnectionOptions {
  return {
    host: REDIS_HOST,
    port: REDIS_PORT,
    maxRetriesPerRequest: null,
  };
}
```

Create `labs/bullmq-worker/src/types.ts`:

```ts
// labs/bullmq-worker/src/types.ts
export const INGESTION_QUEUE_NAME = 'docuflow-ingestion-lab';

export interface ExtractJobData {
  documentId: string;
  workspaceId: string;
  objectKey: string;
  mimeType: 'application/pdf' | 'text/plain';
  /** Lab simulation mode to observe retries and DLQ deterministically */
  simulation?: 'normal' | 'transient-once' | 'poison-corrupt-pdf';
}

export interface ExtractJobResult {
  documentId: string;
  pageCount: number;
  characterCount: number;
  extractedAt: string;
}
```

---

## Step 3: Build the BullMQ Worker, `QueueEvents`, and Graceful Shutdown

Create `labs/bullmq-worker/src/worker.ts`:

**Build `labs/bullmq-worker/src/types.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · labs/bullmq-worker/src/worker.ts.** Add this immediately after the preceding part in `labs/bullmq-worker/src/types.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0216
// labs/bullmq-worker/src/worker.ts
import { Job, QueueEvents, UnrecoverableError, Worker } from 'bullmq';
import { createWorkerConnectionOptions } from './connection.js';
import {
  INGESTION_QUEUE_NAME,
  type ExtractJobData,
  type ExtractJobResult,
} from './types.js';

export async function processExtractionJob(
  job: Job<ExtractJobData, ExtractJobResult>,
): Promise<ExtractJobResult> {
  const { documentId, workspaceId, mimeType, simulation = 'normal' } = job.data;

  // Report live progress visible to QueueEvents listeners
  await job.updateProgress(10);

  if (simulation === 'poison-corrupt-pdf') {
    // UnrecoverableError bypasses remaining retry attempts immediately -> straight to failed (DLQ)
    throw new UnrecoverableError(
      `PDF_CORRUPTED: Document ${documentId} failed magic-byte/xref validation`,
    );
  }

  if (simulation === 'transient-once' && job.attemptsMade === 0) {
    // Ordinary Error triggers BullMQ exponential backoff retry
    throw new Error(`S3_503_SLOWDOWN: Temporary throttle reading ${job.data.objectKey}`);
  }

```

**Check this part.** labs/bullmq-worker/src/worker.ts import { Job, QueueEvents, UnrecoverableError, Worker } from 'bullmq'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-bullmq-worker-comparison-0216-practice-1" type="testing-challenge" title="Verify the failure boundary in types.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/bullmq-worker/src/types.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · Simulate bounded async I/O + extraction latency.** Add this immediately after the preceding part in `labs/bullmq-worker/src/types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0216
  // Simulate bounded async I/O + extraction latency
  await new Promise((resolve) => setTimeout(resolve, 50));
  await job.updateProgress(100);

  return {
    documentId,
    pageCount: mimeType === 'application/pdf' ? 4 : 1,
    characterCount: 1_840,
    extractedAt: new Date().toISOString(),
  };
}

export function startIngestionWorker(queueName = INGESTION_QUEUE_NAME) {
  const worker = new Worker<ExtractJobData, ExtractJobResult>(
    queueName,
    processExtractionJob,
    {
      connection: createWorkerConnectionOptions(),
      concurrency: 4,
      lockDuration: 15_000,    // 15s lock lease, automatically renewed every 7.5s
      stalledInterval: 10_000, // Check active list for expired locks every 10s
      maxStalledCount: 1,      // Fail job permanently if it stalls more than once
    },
  );

  const events = new QueueEvents(queueName, {
    connection: createWorkerConnectionOptions(),
  });

```

**Check this part.** Simulate bounded async I/O + extraction latency await new Promise((resolve) => setTimeout(resolve, 50)); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · worker.on('completed', (job, result) => {.** Add this immediately after the preceding part in `labs/bullmq-worker/src/types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0216
  worker.on('completed', (job, result) => {
    console.log(
      JSON.stringify({
        event: 'job_completed',
        jobId: job.id,
        documentId: result.documentId,
        attemptsMade: job.attemptsMade + 1,
        pageCount: result.pageCount,
      }),
    );
  });

  worker.on('failed', (job, err) => {
    console.warn(
      JSON.stringify({
        event: 'job_failed',
        jobId: job?.id,
        documentId: job?.data.documentId,
        attemptsMade: job?.attemptsMade,
        maxAttempts: job?.opts.attempts,
        error: err.message,
      }),
    );
  });

  worker.on('stalled', (jobId) => {
    console.error(JSON.stringify({ event: 'job_stalled', jobId }));
  });

```

**Check this part.** worker.on('completed', (job, result) => { documentId: result.documentId, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · worker.on('error', (err) => {.** Add this immediately after the preceding part in `labs/bullmq-worker/src/types.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0216
  worker.on('error', (err) => {
    console.error(JSON.stringify({ event: 'worker_redis_error', error: err.message }));
  });

  return { worker, events };
}

// Execute standalone CLI process when invoked directly via `npm run worker`
const isEntrypoint = process.argv[1]?.endsWith('worker.ts') || process.argv[1]?.endsWith('worker.js');
if (isEntrypoint) {
  const { worker, events } = startIngestionWorker();
  console.log(`BullMQ worker listening on queue "${INGESTION_QUEUE_NAME}" (concurrency=4)...`);

  const shutdown = async (signal: string) => {
    console.log(`\nReceived ${signal}: draining active BullMQ jobs...`);
    // worker.close() stops fetching new jobs and waits for in-flight jobs to finish!
    await worker.close();
    await events.close();
    console.log('BullMQ worker shut down cleanly.');
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}
```

**Check this part.** worker.on('error', (err) => { console.error(JSON.stringify({ event: 'worker_redis_error', error: err.message })); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-bullmq-worker-comparison-0216" file="labs/bullmq-worker/src/types.ts" title="Complete types.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// labs/bullmq-worker/src/worker.ts
import { Job, QueueEvents, UnrecoverableError, Worker } from 'bullmq';
import { createWorkerConnectionOptions } from './connection.js';
import {
  INGESTION_QUEUE_NAME,
  type ExtractJobData,
  type ExtractJobResult,
} from './types.js';

export async function processExtractionJob(
  job: Job<ExtractJobData, ExtractJobResult>,
): Promise<ExtractJobResult> {
  const { documentId, workspaceId, mimeType, simulation = 'normal' } = job.data;

  // Report live progress visible to QueueEvents listeners
  await job.updateProgress(10);

  if (simulation === 'poison-corrupt-pdf') {
    // UnrecoverableError bypasses remaining retry attempts immediately -> straight to failed (DLQ)
    throw new UnrecoverableError(
      `PDF_CORRUPTED: Document ${documentId} failed magic-byte/xref validation`,
    );
  }

  if (simulation === 'transient-once' && job.attemptsMade === 0) {
    // Ordinary Error triggers BullMQ exponential backoff retry
    throw new Error(`S3_503_SLOWDOWN: Temporary throttle reading ${job.data.objectKey}`);
  }

  // Simulate bounded async I/O + extraction latency
  await new Promise((resolve) => setTimeout(resolve, 50));
  await job.updateProgress(100);

  return {
    documentId,
    pageCount: mimeType === 'application/pdf' ? 4 : 1,
    characterCount: 1_840,
    extractedAt: new Date().toISOString(),
  };
}

export function startIngestionWorker(queueName = INGESTION_QUEUE_NAME) {
  const worker = new Worker<ExtractJobData, ExtractJobResult>(
    queueName,
    processExtractionJob,
    {
      connection: createWorkerConnectionOptions(),
      concurrency: 4,
      lockDuration: 15_000,    // 15s lock lease, automatically renewed every 7.5s
      stalledInterval: 10_000, // Check active list for expired locks every 10s
      maxStalledCount: 1,      // Fail job permanently if it stalls more than once
    },
  );

  const events = new QueueEvents(queueName, {
    connection: createWorkerConnectionOptions(),
  });

  worker.on('completed', (job, result) => {
    console.log(
      JSON.stringify({
        event: 'job_completed',
        jobId: job.id,
        documentId: result.documentId,
        attemptsMade: job.attemptsMade + 1,
        pageCount: result.pageCount,
      }),
    );
  });

  worker.on('failed', (job, err) => {
    console.warn(
      JSON.stringify({
        event: 'job_failed',
        jobId: job?.id,
        documentId: job?.data.documentId,
        attemptsMade: job?.attemptsMade,
        maxAttempts: job?.opts.attempts,
        error: err.message,
      }),
    );
  });

  worker.on('stalled', (jobId) => {
    console.error(JSON.stringify({ event: 'job_stalled', jobId }));
  });

  worker.on('error', (err) => {
    console.error(JSON.stringify({ event: 'worker_redis_error', error: err.message }));
  });

  return { worker, events };
}

// Execute standalone CLI process when invoked directly via `npm run worker`
const isEntrypoint = process.argv[1]?.endsWith('worker.ts') || process.argv[1]?.endsWith('worker.js');
if (isEntrypoint) {
  const { worker, events } = startIngestionWorker();
  console.log(`BullMQ worker listening on queue "${INGESTION_QUEUE_NAME}" (concurrency=4)...`);

  const shutdown = async (signal: string) => {
    console.log(`\nReceived ${signal}: draining active BullMQ jobs...`);
    // worker.close() stops fetching new jobs and waits for in-flight jobs to finish!
    await worker.close();
    await events.close();
    console.log('BullMQ worker shut down cleanly.');
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}
```
::::
---

## Step 4: Build the Producer and DLQ Inspector CLI

Create `labs/bullmq-worker/src/producer.ts`:

**Build `labs/bullmq-worker/src/producer.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · labs/bullmq-worker/src/producer.ts.** Add this immediately after the preceding part in `labs/bullmq-worker/src/producer.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0337
// labs/bullmq-worker/src/producer.ts
import { Queue } from 'bullmq';
import { createProducerConnectionOptions } from './connection.js';
import { INGESTION_QUEUE_NAME, type ExtractJobData } from './types.js';

export function createIngestionQueue(queueName = INGESTION_QUEUE_NAME) {
  return new Queue<ExtractJobData>(queueName, {
    connection: createProducerConnectionOptions(),
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 500, // 500ms -> 1000ms -> 2000ms
      },
      // Mandatory in production: bound Redis memory usage!
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
    },
  });
}

```

**Check this part.** labs/bullmq-worker/src/producer.ts import { Queue } from 'bullmq'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-bullmq-worker-comparison-0337-practice-1" type="testing-challenge" title="Verify the failure boundary in producer.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/bullmq-worker/src/producer.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · const isEntrypoint = process.argv[1]?.endsWith('producer.ts') || process.argv[1]?.endsWith('producer.js');.** Add this immediately after the preceding part in `labs/bullmq-worker/src/producer.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0337
const isEntrypoint = process.argv[1]?.endsWith('producer.ts') || process.argv[1]?.endsWith('producer.js');
if (isEntrypoint) {
  const queue = createIngestionQueue();
  try {
    const batch: ExtractJobData[] = [
      {
        documentId: 'doc_clean_pdf',
        workspaceId: 'ws_acme',
        objectKey: 'workspaces/ws_acme/doc_clean_pdf',
        mimeType: 'application/pdf',
        simulation: 'normal',
      },
      {
        documentId: 'doc_flaky_s3',
        workspaceId: 'ws_acme',
        objectKey: 'workspaces/ws_acme/doc_flaky_s3',
        mimeType: 'text/plain',
        simulation: 'transient-once',
      },
      {
        documentId: 'doc_poison_pdf',
        workspaceId: 'ws_acme',
        objectKey: 'workspaces/ws_acme/doc_poison_pdf',
        mimeType: 'application/pdf',
        simulation: 'poison-corrupt-pdf',
      },
    ];

```

**Check this part.** const isEntrypoint = process.argv[1]?.endsWith('producer.ts') || process.argv[1]?.endsWith('producer.js'); const queue = createIngestionQueue(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · for (const payload of batch) {.** Add this immediately after the preceding part in `labs/bullmq-worker/src/producer.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0337
    for (const payload of batch) {
      // Setting jobId prevents duplicate enqueues while a job with the same ID is still in Redis
      const job = await queue.add('extract-document', payload, {
        jobId: `extract:${payload.workspaceId}:${payload.documentId}`,
      });
      console.log(`Enqueued job ${job.id} (${payload.simulation})`);
    }
  } finally {
    await queue.close();
  }
}
```

**Check this part.** for (const payload of batch) { Setting jobId prevents duplicate enqueues while a job with the same ID is still in Redis Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-bullmq-worker-comparison-0337" file="labs/bullmq-worker/src/producer.ts" title="Complete producer.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// labs/bullmq-worker/src/producer.ts
import { Queue } from 'bullmq';
import { createProducerConnectionOptions } from './connection.js';
import { INGESTION_QUEUE_NAME, type ExtractJobData } from './types.js';

export function createIngestionQueue(queueName = INGESTION_QUEUE_NAME) {
  return new Queue<ExtractJobData>(queueName, {
    connection: createProducerConnectionOptions(),
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 500, // 500ms -> 1000ms -> 2000ms
      },
      // Mandatory in production: bound Redis memory usage!
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
    },
  });
}

const isEntrypoint = process.argv[1]?.endsWith('producer.ts') || process.argv[1]?.endsWith('producer.js');
if (isEntrypoint) {
  const queue = createIngestionQueue();
  try {
    const batch: ExtractJobData[] = [
      {
        documentId: 'doc_clean_pdf',
        workspaceId: 'ws_acme',
        objectKey: 'workspaces/ws_acme/doc_clean_pdf',
        mimeType: 'application/pdf',
        simulation: 'normal',
      },
      {
        documentId: 'doc_flaky_s3',
        workspaceId: 'ws_acme',
        objectKey: 'workspaces/ws_acme/doc_flaky_s3',
        mimeType: 'text/plain',
        simulation: 'transient-once',
      },
      {
        documentId: 'doc_poison_pdf',
        workspaceId: 'ws_acme',
        objectKey: 'workspaces/ws_acme/doc_poison_pdf',
        mimeType: 'application/pdf',
        simulation: 'poison-corrupt-pdf',
      },
    ];

    for (const payload of batch) {
      // Setting jobId prevents duplicate enqueues while a job with the same ID is still in Redis
      const job = await queue.add('extract-document', payload, {
        jobId: `extract:${payload.workspaceId}:${payload.documentId}`,
      });
      console.log(`Enqueued job ${job.id} (${payload.simulation})`);
    }
  } finally {
    await queue.close();
  }
}
```
::::
Create `labs/bullmq-worker/src/inspect-dlq.ts`:

```ts
// labs/bullmq-worker/src/inspect-dlq.ts
import { createIngestionQueue } from './producer.js';

const queue = createIngestionQueue();
try {
  const counts = await queue.getJobCounts('wait', 'active', 'delayed', 'completed', 'failed');
  console.log('Queue state counts:', counts);

  const failedJobs = await queue.getFailed(0, 20);
  if (failedJobs.length === 0) {
    console.log('Dead-Letter set (failed) is empty.');
  } else {
    console.log('\nFailed jobs (DLQ):');
    console.table(
      failedJobs.map((j) => ({
        id: j.id,
        documentId: j.data.documentId,
        workspaceId: j.data.workspaceId,
        attemptsMade: j.attemptsMade,
        failedReason: j.failedReason,
      })),
    );
  }
} finally {
  await queue.close();
}
```

### Running the Lab Live in Two Terminals

Terminal 1 (start the worker):

```bash
cd labs/bullmq-worker
npm run worker
```

Terminal 2 (enqueue the batch, wait 1 second, then inspect the DLQ):

```bash
cd labs/bullmq-worker
npm run enqueue
sleep 1
npm run dlq
```

Observe Terminal 1: `doc_clean_pdf` completes in ~50 ms; `doc_flaky_s3` fails attempt 1, moves to Redis `delayed` ZSET for 500 ms, and completes cleanly on attempt 2; `doc_poison_pdf` throws `UnrecoverableError` and immediately lands in `failed` (DLQ) without wasting retries. Terminal 2's `npm run dlq` prints the exact Redis job counts and failed table. Press `Ctrl+C` in Terminal 1 to observe graceful draining.

---

## Step 5: Automated Vitest Integration Suite

Create `labs/bullmq-worker/test/bullmq-worker.spec.ts`:

**Build `labs/bullmq-worker/test/bullmq-worker.spec.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · labs/bullmq-worker/test/bullmq-worker.spec.ts.** Add this immediately after the preceding part in `labs/bullmq-worker/test/bullmq-worker.spec.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0457
// labs/bullmq-worker/test/bullmq-worker.spec.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Queue, QueueEvents, Worker } from 'bullmq';
import { createIngestionQueue } from '../src/producer.js';
import { startIngestionWorker } from '../src/worker.js';
import type { ExtractJobData, ExtractJobResult } from '../src/types.js';

describe('Standalone Lab: BullMQ + Redis 7 Worker Pipeline', () => {
  const queueName = `lab-test-${randomUUID().slice(0, 8)}`;
  let queue: Queue<ExtractJobData>;
  let worker: Worker<ExtractJobData, ExtractJobResult>;
  let events: QueueEvents;

  beforeAll(async () => {
    queue = createIngestionQueue(queueName);
    const started = startIngestionWorker(queueName);
    worker = started.worker;
    events = started.events;
    await events.waitUntilReady();
  });

  afterAll(async () => {
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

```

**Check this part.** labs/bullmq-worker/test/bullmq-worker.spec.ts import { randomUUID } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-bullmq-worker-comparison-0457-practice-1" type="testing-challenge" title="Verify the failure boundary in bullmq-worker.spec.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/bullmq-worker/test/bullmq-worker.spec.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · it('processes a normal PDF job and returns structured metadata', async () => {.** Add this immediately after the preceding part in `labs/bullmq-worker/test/bullmq-worker.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0457
  it('processes a normal PDF job and returns structured metadata', async () => {
    const job = await queue.add('extract', {
      documentId: 'doc_1',
      workspaceId: 'ws_test',
      objectKey: 'workspaces/ws_test/doc_1',
      mimeType: 'application/pdf',
      simulation: 'normal',
    });

    const result = await job.waitUntilFinished(events, 5_000);
    expect(result.documentId).toBe('doc_1');
    expect(result.pageCount).toBe(4);
  });

  it('automatically retries transient errors with exponential backoff and succeeds', async () => {
    const job = await queue.add(
      'extract',
      {
        documentId: 'doc_2',
        workspaceId: 'ws_test',
        objectKey: 'workspaces/ws_test/doc_2',
        mimeType: 'text/plain',
        simulation: 'transient-once',
      },
      { attempts: 3, backoff: { type: 'exponential', delay: 100 } },
    );

    const result = await job.waitUntilFinished(events, 5_000);
    expect(result.documentId).toBe('doc_2');

```

**Check this part.** it('processes a normal PDF job and returns structured metadata', async () => { const job = await queue.add('extract', { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · const refreshed = await queue.getJob(job.id!);.** Add this immediately after the preceding part in `labs/bullmq-worker/test/bullmq-worker.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-bullmq-worker-comparison-0457
    const refreshed = await queue.getJob(job.id!);
    expect(refreshed?.attemptsMade).toBe(2);
  });

  it('quarantines UnrecoverableError poison pills in failed set on attempt 1', async () => {
    const job = await queue.add(
      'extract',
      {
        documentId: 'doc_poison',
        workspaceId: 'ws_test',
        objectKey: 'workspaces/ws_test/doc_poison',
        mimeType: 'application/pdf',
        simulation: 'poison-corrupt-pdf',
      },
      { attempts: 3, backoff: { type: 'exponential', delay: 100 } },
    );

    await expect(job.waitUntilFinished(events, 5_000)).rejects.toThrow(/PDF_CORRUPTED/);

    const failed = await queue.getFailed(0, 10);
    const match = failed.find((f) => f.id === job.id);
    expect(match).toBeDefined();
    expect(match?.attemptsMade).toBe(1); // Bypassed attempts 2 & 3 immediately
  });
});
```

**Check this part.** const refreshed = await queue.getJob(job.id!); expect(refreshed?.attemptsMade).toBe(2); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-bullmq-worker-comparison-0457" file="labs/bullmq-worker/test/bullmq-worker.spec.ts" title="Complete bullmq-worker.spec.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// labs/bullmq-worker/test/bullmq-worker.spec.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Queue, QueueEvents, Worker } from 'bullmq';
import { createIngestionQueue } from '../src/producer.js';
import { startIngestionWorker } from '../src/worker.js';
import type { ExtractJobData, ExtractJobResult } from '../src/types.js';

describe('Standalone Lab: BullMQ + Redis 7 Worker Pipeline', () => {
  const queueName = `lab-test-${randomUUID().slice(0, 8)}`;
  let queue: Queue<ExtractJobData>;
  let worker: Worker<ExtractJobData, ExtractJobResult>;
  let events: QueueEvents;

  beforeAll(async () => {
    queue = createIngestionQueue(queueName);
    const started = startIngestionWorker(queueName);
    worker = started.worker;
    events = started.events;
    await events.waitUntilReady();
  });

  afterAll(async () => {
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('processes a normal PDF job and returns structured metadata', async () => {
    const job = await queue.add('extract', {
      documentId: 'doc_1',
      workspaceId: 'ws_test',
      objectKey: 'workspaces/ws_test/doc_1',
      mimeType: 'application/pdf',
      simulation: 'normal',
    });

    const result = await job.waitUntilFinished(events, 5_000);
    expect(result.documentId).toBe('doc_1');
    expect(result.pageCount).toBe(4);
  });

  it('automatically retries transient errors with exponential backoff and succeeds', async () => {
    const job = await queue.add(
      'extract',
      {
        documentId: 'doc_2',
        workspaceId: 'ws_test',
        objectKey: 'workspaces/ws_test/doc_2',
        mimeType: 'text/plain',
        simulation: 'transient-once',
      },
      { attempts: 3, backoff: { type: 'exponential', delay: 100 } },
    );

    const result = await job.waitUntilFinished(events, 5_000);
    expect(result.documentId).toBe('doc_2');

    const refreshed = await queue.getJob(job.id!);
    expect(refreshed?.attemptsMade).toBe(2);
  });

  it('quarantines UnrecoverableError poison pills in failed set on attempt 1', async () => {
    const job = await queue.add(
      'extract',
      {
        documentId: 'doc_poison',
        workspaceId: 'ws_test',
        objectKey: 'workspaces/ws_test/doc_poison',
        mimeType: 'application/pdf',
        simulation: 'poison-corrupt-pdf',
      },
      { attempts: 3, backoff: { type: 'exponential', delay: 100 } },
    );

    await expect(job.waitUntilFinished(events, 5_000)).rejects.toThrow(/PDF_CORRUPTED/);

    const failed = await queue.getFailed(0, 10);
    const match = failed.find((f) => f.id === job.id);
    expect(match).toBeDefined();
    expect(match?.attemptsMade).toBe(1); // Bypassed attempts 2 & 3 immediately
  });
});
```
::::
Run the test suite:

```bash
cd labs/bullmq-worker
npm test
```

Expected output:

```text
 ✓ test/bullmq-worker.spec.ts (3 tests) 380ms
   ✓ Standalone Lab: BullMQ + Redis 7 Worker Pipeline (3)
     ✓ processes a normal PDF job and returns structured metadata
     ✓ automatically retries transient errors with exponential backoff and succeeds
     ✓ quarantines UnrecoverableError poison pills in failed set on attempt 1

 Test Files  1 passed (1)
      Tests  3 passed (3)
```

---

## Engineering Comparison Matrix: PostgreSQL `SKIP LOCKED` vs. Redis + BullMQ

Now that you have built **both** real pipelines—DocuFlow's PostgreSQL `FOR UPDATE SKIP LOCKED` worker (Lessons 57–58) and this Redis + BullMQ worker (Lesson 59)—evaluate them across 10 production engineering dimensions:

| Dimension | PostgreSQL `FOR UPDATE SKIP LOCKED` (DocuFlow) | Redis 7 + BullMQ (`labs/bullmq-worker`) |
| :--- | :--- | :--- |
| **ACID Transactionality with App State** | **Native**: Document upload metadata and `status = 'QUEUED'` commit in the exact same SQL transaction—zero dual-write bugs. | **External**: Requires either a PostgreSQL Transactional Outbox relay or a periodic reconciler to guarantee zero lost jobs on crash. |
| **Durability Guarantees** | Full PostgreSQL WAL (`fsync` on commit). Zero committed jobs lost on crash. | RAM-first. With AOF `everysec`, <= 1 second window on hard power loss; RDB loses minutes. |
| **Dispatch Latency** | ~50–1,000 ms (poll interval), or ~10 ms with `LISTEN/NOTIFY`. | **< 5 ms** push-like wakeup via Redis blocking markers (`BZPOPMIN`). |
| **Peak Throughput** | ~100 – 5,000 jobs/sec before MVCC dead-tuple churn and WAL IOPS affect OLTP queries. | **10,000 – 100,000+ jobs/sec** with minimal CPU overhead on a single Redis node. |
| **SQL Queryability & Multi-Tenancy** | Full SQL (`WHERE workspace_id = $1`, JOINs, ad-hoc DLQ analytics, foreign keys). | Key-value lookup only; filtering 50,000 queued jobs by `workspaceId` requires scanning Redis Hashes or maintaining secondary indexes. |
| **Leasing & Crash Recovery** | Explicit `lease_expires_at` + monotonic `attempts` fencing in SQL `WHERE` clause. | Built-in `lockDuration`, automatic lock-renewal timer, and `moveStalledJobsToWait` Lua script. |
| **Built-In Scheduling Features** | Manual SQL columns for delays, priorities, and retries; cron/rate-limiting built in app code. | First-class delayed jobs, priorities, repeatable cron schedules, per-queue rate limiters, and parent-child dependency flows. |
| **Memory & Storage Bounds** | Disk-backed; safely absorbs millions of queued rows without OOMing RAM. | RAM-bounded (`maxmemory`); requires strict `removeOnComplete`/`removeOnFail` caps and `noeviction`. |
| **Failure Blast Radius** | Heavy queue traffic shares IOPS/connections with primary OLTP database. | Isolated from PostgreSQL—but adds a new stateful cluster to monitor, back up, and fail over. |
| **Ideal Workload Fit** | Transactional workflows under ~1,000 jobs/sec (DocuFlow ingestion, webhook outbox, billing state machines). | High-throughput pipelines, fan-out notifications, media transcoding, rate-limited external API scraping, complex DAG workflows. |

### The Pragmatic Scaling Path

Many mature production systems combine **both** patterns as they scale:

1. **Stage 1 (0 – 1,000 jobs/sec)**: Use PostgreSQL `FOR UPDATE SKIP LOCKED` directly (exact DocuFlow Milestone 6 design). Zero extra brokers, zero dual-write bugs, trivial backups and SQL debugging.
2. **Stage 2 (High throughput or rich scheduling)**: Keep PostgreSQL as the **Transactional Outbox** source of truth, and run a lightweight outbox relay that enqueues jobs into **BullMQ** (using `jobId = outboxId` for idempotent deduplication). You get ACID zero-loss durability *and* BullMQ's sub-5 ms dispatch, rate limiters, and horizontal worker isolation!

---

## Independent Implementation Challenges

1. **Stalled-Job Recovery Test**: Add a 4th Vitest case where a worker simulates a blocked event loop (or kills its lock key directly in Redis via `ioredis.del('bull:...:lock')`) with `lockDuration: 500` and `stalledInterval: 500`, proving BullMQ automatically moves the job back to `wait` and completes it on a second worker.
2. **DLQ Replay Flag**: Enhance `src/inspect-dlq.ts` to accept `--replay <jobId>`, updating the job's `data.simulation = 'normal'` via `job.updateData(...)` and calling `await job.retry()`, then verify the worker picks it up and marks it completed.

---

## Acceptance Criteria Checklist

- [ ] `labs/bullmq-worker/compose.yaml` starts Redis 7 on `127.0.0.1:56379` with `--maxmemory-policy noeviction` and `--appendonly yes`.
- [ ] `src/connection.ts` configures `maxRetriesPerRequest: null` for Worker connections and fail-fast `enableOfflineQueue: false` for Producer connections.
- [ ] `src/worker.ts` configures concurrency, `lockDuration`, `stalledInterval`, `maxStalledCount`, `UnrecoverableError`, `QueueEvents`, and graceful `SIGTERM`/`SIGINT` draining.
- [ ] `src/producer.ts` sets exponential backoff and bounded `removeOnComplete` / `removeOnFail` retention.
- [ ] All 3 Vitest integration tests in `test/bullmq-worker.spec.ts` pass against local Redis 7.

---

## References and Further Reading

- [BullMQ Official Guide](https://docs.bullmq.io/)
- [BullMQ: Retrying Failing Jobs & `UnrecoverableError`](https://docs.bullmq.io/guide/retrying-failing-jobs)
- [BullMQ: Going to Production](https://docs.bullmq.io/guide/going-to-production)
- [Redis Documentation: Memory Eviction Policies](https://redis.io/docs/latest/develop/reference/eviction/)
