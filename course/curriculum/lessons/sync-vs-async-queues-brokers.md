## Prerequisites and Learning Objectives

Before starting this lesson, review [DocuFlow Milestone 5: Integrity Verification, Quotas, Secure Downloads, and Cleanup](/lesson/docuflow-quotas-downloads-cleanup), [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop), and [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes).

By the end of this lesson, you will be able to:

- Decide rigorously which operations belong inside the synchronous HTTP request-response cycle and which must be moved to asynchronous background processing.
- Model a background processing architecture using **producers**, **queues**, and **consumers** and explain how queues absorb traffic bursts through **load leveling**.
- Apply basic queueing metrics (arrival rate, service rate, concurrency, queue depth, and Little's Law) to predict backlog growth and design bounded backpressure.
- Compare five real-world background job mechanisms—in-process fire-and-forget, PostgreSQL queues, Redis/BullMQ queues, dedicated message brokers (RabbitMQ/SQS), and distributed commit logs (Kafka)—across durability, latency, transactionality, and operational complexity.

---

## The Motivating Engineering Problem

At the end of Module 6, DocuFlow accepts a PDF or plain-text file, verifies its SHA-256 checksum and workspace storage quota, stores the bytes in private S3 object storage, and sets `documents.status = 'QUEUED'`. Now we want to extract the document's full text and page count so users can search across their workspace.

A tempting first instinct is to extract the text directly inside the upload HTTP handler before sending the response:

```text
Client  -->  POST /upload  -->  Write to S3  -->  Parse 10 MB PDF (2.4s CPU)  -->  Update DB  -->  200 OK
```

In a local test with one user and a 2 KB file, this feels effortless. Under production conditions, synchronous execution of slow or unreliable work breaks four foundational backend properties simultaneously:

1. **Latency Budgets and Gateway Timeouts**: Reverse proxies (Nginx, Caddy, AWS ALB, Cloudflare) enforce request timeouts—commonly 30 to 60 seconds. A batch of complex PDFs, a slow third-party webhook server, or an overloaded OCR service quickly pushes response latency past the gateway timeout. The proxy returns `504 Gateway Timeout` to the client even though your server is still burning CPU parsing the file.
2. **Event-Loop Starvation and Connection Exhaustion**: Recall from [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop) that JavaScript executes on a single main thread. If `POST /upload` spends 400 ms synchronously decompressing PDF streams, *every* other HTTP request on that Node.js instance—including `/health/live`, login, and fast document reads—freezes for 400 ms. Even for I/O-bound slow work (calling an external email API that takes 8 seconds), holding an HTTP socket and a PostgreSQL connection open ties up finite file descriptors and pool slots.
3. **Retry Amplification**: When a client or load balancer times out waiting for a slow synchronous `POST`, it frequently retries. Now two copies of the same expensive PDF parse or billing charge run concurrently, compounding the overload.
4. **Coupled Availability**: If your upload endpoint synchronously sends a Slack notification or webhook, an outage at Slack causes your users' file uploads to fail with `500 Internal Server Error`, even though PostgreSQL and S3 are completely healthy.

The architectural cure is **decoupling request acceptance from background execution**.

---

## Synchronous vs. Asynchronous Boundaries

Not everything should be asynchronous. Moving *too much* work out of the request cycle creates confusing user experiences where clients cannot tell whether their input was even valid. A disciplined backend engineer splits every write operation along a clear boundary:

| Must Stay Synchronous (Inside HTTP Request) | Must Move Asynchronous (Background Worker) |
| :--- | :--- |
| Authentication, session validation, and RBAC checks | CPU-intensive parsing (PDF extraction, video transcoding, image resizing) |
| Schema validation, magic-byte inspection, and quota enforcement | Outbound network calls to third parties (email, SMS, webhooks, payment polling) |
| Durable commit of intent (writing the S3 object and recording `status = 'QUEUED'` in PostgreSQL) | Multi-step enrichment pipelines (OCR, embeddings, virus scanning) |
| Immediate business invariants the client needs right now (unique title conflict -> `409 Conflict`) | Bulk fan-out work (sending notifications to 5,000 workspace members, CSV exports) |

Notice the dividing principle: **do the minimum durable work required to validate and accept the user's intent, commit it atomically, return quickly (`200 OK` or `202 Accepted`), and perform heavy or fragile downstream work asynchronously.**

```mermaid
flowchart LR
    subgraph SyncPath["Synchronous HTTP Request (Target < 100ms)"]
        Client["Client"] --> Api["API Server (Validate + S3 Put + DB Commit)"]
        Api --> Db["PostgreSQL (status: QUEUED)"]
        Api --> Resp["Fast HTTP Response (202 / 200 QUEUED)"]
    end

    subgraph AsyncPath["Asynchronous Processing (Seconds to Minutes)"]
        Db --> Queue["Durable Work Queue"]
        Queue --> W1["Worker 1 (Extract PDF)"]
        Queue --> W2["Worker 2 (Extract PDF)"]
        W1 --> DbDone["PostgreSQL (status: INDEXED)"]
        W2 --> DbDone
    end
```

### Producers, Queues, and Consumers

Every asynchronous job system consists of three roles:

- **Producer**: Code that creates a unit of work (a *job* or *message*) and submits it to a durable buffer. In DocuFlow, the upload completion endpoint acts as the producer when it transitions a document to `QUEUED`.
- **Queue (or Broker)**: A durable intermediate data structure that holds pending jobs until a worker has capacity to execute them. It decouples the *rate* at which requests arrive from the *rate* at which work executes.
- **Consumer (Worker)**: A background loop (either in the same process or in separately scaled worker containers) that claims jobs from the queue, executes the work, and records success or schedules a retry on failure.

```mermaid
sequenceDiagram
    participant C as "Client"
    participant A as "DocuFlow API (Producer)"
    participant S3 as "Object Storage (S3)"
    participant DB as "PostgreSQL (Durable Queue)"
    participant W as "Ingestion Worker (Consumer)"

    C->>A: "PUT /documents/doc_1/content (PDF bytes)"
    A->>S3: "PutObject(workspaces/acme/doc_1)"
    S3-->>A: "200 OK"
    A->>DB: "UPDATE documents SET status = 'QUEUED'"
    DB-->>A: "Committed"
    A-->>C: "200 OK (status: QUEUED, < 50ms)"

    W->>DB: "Claim next runnable job (SKIP LOCKED)"
    DB-->>W: "doc_1 (status: PROCESSING)"
    W->>S3: "GetObject(workspaces/acme/doc_1)"
    S3-->>W: "PDF bytes"
    Note over W: "Parse PDF text & page count (800ms CPU)"
    W->>DB: "UPDATE documents SET extracted_text = ..., status = 'INDEXED'"
    C->>A: "GET /documents/doc_1"
    A-->>C: "200 OK (status: INDEXED, pageCount: 14)"
```

---

## Queueing Theory Intuition and Load Leveling

Why does inserting a queue between producers and consumers prevent outages during traffic spikes? Consider a simple quantitative model:

- Let $\lambda$ (**arrival rate**) be the number of jobs submitted per second.
- Let $\mu$ (**service rate**) be the number of jobs a single worker completes per second.
- Let $c$ be the number of concurrent workers. The system's maximum sustainable throughput is $c \cdot \mu$.

Suppose DocuFlow's average upload traffic is $\lambda = 5\text{ docs/sec}$, each PDF takes $200\text{ ms}$ ($\mu = 5\text{ docs/sec/worker}$), and we run $c = 2$ workers (capacity $= 10\text{ docs/sec}$). Under normal traffic, utilization $\rho = \frac{\lambda}{c\mu} = \frac{5}{10} = 0.50$ (50%).

Now a customer imports a folder of 200 contracts in 2 seconds ($\lambda_{\text{burst}} = 100\text{ docs/sec}$):

- **Without a queue (synchronous)**: All 200 uploads try to parse simultaneously. Memory spikes by $200 \times \text{PDF size}$, CPU thrashing pushes every request's latency above 20 seconds, database connections max out, and the API crashes or drops requests.
- **With a queue (load leveling)**: The API validates and enqueues all 200 jobs in ~2 seconds. Queue depth momentarily jumps to ~180 jobs. Meanwhile, the 2 workers calmly drain the queue at their steady capacity of $10\text{ docs/sec}$, clearing the entire burst in 20 seconds with flat CPU and constant memory!

### Little's Law and Bounded Backpressure

**Little's Law** relates average queue length ($L$), arrival rate ($\lambda$), and average wait time ($W$):

$$L = \lambda \cdot W$$

If 1,000 jobs sit in a queue and workers drain at 10 jobs/sec, a newly enqueued job will wait roughly $W = \frac{1000}{10} = 100\text{ seconds}$ before finishing.

Notice what happens if sustained arrival rate exceeds service capacity ($\lambda > c\mu$) for an extended period: the queue grows without bound, $W \to \infty$, and memory or disk fills up until the broker crashes. Load leveling absorbs **temporary bursts**; it cannot cure chronic under-provisioning. Production queues therefore enforce **bounded depth** (rejecting new work with `429 Too Many Requests` or `503 Service Unavailable` + `Retry-After` once backlog exceeds a safe ceiling) and monitor **queue age** (the age of the oldest unprocessed job) to trigger autoscaling or alerts.

---

## Work Queues vs. Pub/Sub and Event Streams

"Message queue" is often used loosely to describe two distinct communication patterns:

1. **Point-to-Point Work Queue (Competing Consumers)**: Each job is processed by **one** worker out of a pool. Adding more workers increases throughput horizontally. Example: PDF text extraction—you want *one* worker to extract `doc_42`, not every worker doing the same parse redundantly.
2. **Publish/Subscribe (Pub/Sub) and Event Logs**: Each event is broadcast to **multiple independent consumer groups**, each performing a different reaction. Example: when `document.indexed` fires, the Billing service updates usage meters, the Webhook service notifies customer URLs, and the Analytics pipeline updates warehouse tables independently.

---

## Comparing Background Processing Architectures

Choosing the right queueing mechanism is one of the highest-leverage architectural decisions in backend engineering. Over-engineering with Kafka on day one slows teams down for months; under-engineering with unpersisted Promises loses customer data on every deploy.

| Mechanism | Durability Across Crash | Transactional with App DB? | Typical Throughput | Latency to Start | Operational Footprint | Best Fit |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **In-Process Fire-and-Forget** (`setImmediate` / floating Promise) | None (lost on crash or deploy) | No | High (RAM speed) | < 1 ms | Zero | Non-critical ephemeral telemetry only; **never** for user data |
| **PostgreSQL Queue** (`FOR UPDATE SKIP LOCKED`) | Full ACID (WAL-backed) | **Yes** (same SQL transaction!) | ~100 to 5,000 jobs/sec | 50 ms – 1,000 ms (poll or `LISTEN/NOTIFY`) | Zero extra infra (uses existing DB) | Moderate-volume transactional workflows (DocuFlow ingestion & webhooks) |
| **Redis Queue (BullMQ)** | Configurable (AOF/RDB; RAM-bounded) | No (requires outbox or tolerating dual-write) | ~10,000 to 100,000 jobs/sec | < 5 ms | Redis instance (dedicated, `noeviction`) | High-throughput jobs, rate limiting, cron/delayed jobs, parent-child flows |
| **Dedicated Message Broker** (RabbitMQ / AWS SQS) | Disk-backed / Multi-AZ replicated | No (requires outbox) | ~10,000 to 100,000+ msg/sec | 5 ms – 50 ms | Managed cloud service or broker cluster | Multi-service microservices routing (RabbitMQ exchanges) or serverless decoupling (SQS) |
| **Distributed Commit Log** (Apache Kafka / Redpanda) | Replicated immutable disk log | No (requires outbox / CDC) | 100,000 to millions msg/sec | 5 ms – 50 ms | High (clustered brokers, partitions, ops) | High-volume event streaming, audit logs, multi-consumer replayable pipelines |

### Why In-Process Fire-and-Forget Fails in Production

You will occasionally see code like this in tutorials:

```ts
// ANTI-PATTERN — DO NOT USE FOR DURABLE WORK
@Post('upload')
async upload(@Body() body: UploadDto) {
  await this.db.save(body);
  // Floating promise: not awaited!
  void this.extractPdf(body.id).catch((err) => console.error(err));
  return { status: 'QUEUED' };
}
```

This fails in four catastrophic ways:

1. **Silent Data Loss on Restart**: When Kubernetes or Docker sends `SIGTERM` during a rolling deployment—or the container hits an Out-Of-Memory kill—every in-flight unpersisted promise vanishes. The database still says `QUEUED`, and nothing will ever pick it up again.
2. **Unbounded Concurrency**: If 500 users upload simultaneously, 500 `extractPdf` calls launch at once on the same process, starving the event loop and crashing the server.
3. **No Automatic Retries**: If S3 hiccups for 3 seconds, the `.catch()` logs an error and the document is stranded forever.
4. **No Horizontal Worker Isolation**: You cannot scale PDF workers independently from API servers.

DocuFlow therefore uses a **PostgreSQL durable queue** for Milestone 6 (giving us rock-solid ACID transactionality and zero extra brokers), and in [Standalone Lab: Building a BullMQ Document Worker and Comparing Queue Architectures](/lesson/lab-bullmq-worker-comparison) we build the exact same worker on **Redis + BullMQ** so you can benchmark and compare both architectures firsthand.

---

## Executable Local Experiment: Synchronous Blocking vs. Queue Load Leveling

Let's prove the load-leveling behavior quantitatively using a standalone Node.js 24 script with zero external dependencies.

Create a file named `queue-load-leveling.mjs`:

**Build `sync-vs-async-queues-brokers-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · queue-load-leveling.mjs.** Add this immediately after the preceding part in `sync-vs-async-queues-brokers-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-sync-vs-async-queues-brokers-0180
// queue-load-leveling.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node queue-load-leveling.mjs

import { performance } from 'node:perf_hooks';

const BURST_SIZE = 40;
const ARRIVAL_SPAN_MS = 200; // 40 requests arrive in 200ms (200 req/s burst)
const JOB_WORK_MS = 60;      // Each PDF parse takes 60ms of processing time
const WORKER_CONCURRENCY = 4; // Max 4 jobs processed in parallel (~66 jobs/s capacity)
const HTTP_SLA_TIMEOUT_MS = 250; // API gateway times out requests > 250ms

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Simulates a fixed-capacity backend resource (e.g., 4 CPU cores / 4 parser slots)
class BoundedProcessor {
  constructor(concurrency) {
    this.concurrency = concurrency;
    this.active = 0;
    this.waiters = [];
  }

```

**Check this part.** Dependencies: Node.js 24 built-ins only Run: node queue-load-leveling.mjs Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-sync-vs-async-queues-brokers-0180-practice-1" type="testing-challenge" title="Verify the failure boundary in sync-vs-async-queues-brokers-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `sync-vs-async-queues-brokers-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · async runJob() {.** Add this immediately after the preceding part in `sync-vs-async-queues-brokers-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-sync-vs-async-queues-brokers-0180
  async runJob() {
    if (this.active >= this.concurrency) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      await sleep(JOB_WORK_MS);
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

async function runSynchronousMode() {
  const processor = new BoundedProcessor(WORKER_CONCURRENCY);
  const latencies = [];
  let timeouts = 0;

  const start = performance.now();
  const requests = Array.from({ length: BURST_SIZE }, async (_, idx) => {
    await sleep((idx / BURST_SIZE) * ARRIVAL_SPAN_MS);
    const reqStart = performance.now();

    // Synchronous handler waits for the heavy job before replying to HTTP client
    await processor.runJob();

```

**Check this part.** if (this.active >= this.concurrency) { await new Promise((resolve) => this.waiters.push(resolve)); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · const elapsed = performance.now() - reqStart;.** Add this immediately after the preceding part in `sync-vs-async-queues-brokers-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-sync-vs-async-queues-brokers-0180
    const elapsed = performance.now() - reqStart;
    latencies.push(elapsed);
    if (elapsed > HTTP_SLA_TIMEOUT_MS) timeouts += 1;
  });

  await Promise.all(requests);
  const totalMs = performance.now() - start;
  latencies.sort((a, b) => a - b);

  return {
    mode: 'SYNCHRONOUS',
    httpP50Ms: Math.round(latencies[Math.floor(latencies.length * 0.5)]),
    httpP95Ms: Math.round(latencies[Math.floor(latencies.length * 0.95)]),
    httpTimeouts: timeouts,
    totalDrainMs: Math.round(totalMs),
  };
}

async function runQueuedMode(maxQueueDepth = 100) {
  const queue = [];
  const httpLatencies = [];
  const endToEndLatencies = [];
  let rejected503 = 0;
  let peakDepth = 0;
  let completed = 0;

  let resolveAllDone;
  const allDone = new Promise((resolve) => {
    resolveAllDone = resolve;
  });

```

**Check this part.** const elapsed = performance.now() - reqStart; if (elapsed > HTTP_SLA_TIMEOUT_MS) timeouts += 1; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · Start bounded worker pool.** Add this immediately after the preceding part in `sync-vs-async-queues-brokers-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-sync-vs-async-queues-brokers-0180
  // Start bounded worker pool
  let activeWorkers = 0;
  function pump() {
    while (activeWorkers < WORKER_CONCURRENCY && queue.length > 0) {
      const job = queue.shift();
      activeWorkers += 1;
      sleep(JOB_WORK_MS).then(() => {
        activeWorkers -= 1;
        endToEndLatencies.push(performance.now() - job.enqueuedAt);
        completed += 1;
        if (completed === BURST_SIZE - rejected503) {
          resolveAllDone();
        } else {
          pump();
        }
      });
    }
  }

  const start = performance.now();
  const requests = Array.from({ length: BURST_SIZE }, async (_, idx) => {
    await sleep((idx / BURST_SIZE) * ARRIVAL_SPAN_MS);
    const reqStart = performance.now();

    // Bounded backpressure check
    if (queue.length >= maxQueueDepth) {
      rejected503 += 1;
      httpLatencies.push(performance.now() - reqStart);
      return;
    }

```

**Check this part.** Start bounded worker pool while (activeWorkers < WORKER_CONCURRENCY && queue.length > 0) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-sync-vs-async-queues-brokers-0180-practice-2" type="testing-challenge" title="Verify the failure boundary in sync-vs-async-queues-brokers-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `sync-vs-async-queues-brokers-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · Fast durable enqueue simulation (2ms DB write).** Add this immediately after the preceding part in `sync-vs-async-queues-brokers-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-sync-vs-async-queues-brokers-0180
    // Fast durable enqueue simulation (2ms DB write)
    await sleep(2);
    queue.push({ id: idx, enqueuedAt: performance.now() });
    if (queue.length > peakDepth) peakDepth = queue.length;

    httpLatencies.push(performance.now() - reqStart);
    pump();
  });

  await Promise.all(requests);
  await allDone;

  const totalMs = performance.now() - start;
  httpLatencies.sort((a, b) => a - b);
  endToEndLatencies.sort((a, b) => a - b);

  return {
    mode: `ASYNC_QUEUE (maxDepth=${maxQueueDepth})`,
    httpP50Ms: Math.round(httpLatencies[Math.floor(httpLatencies.length * 0.5)]),
    httpP95Ms: Math.round(httpLatencies[Math.floor(httpLatencies.length * 0.95)]),
    httpTimeouts: httpLatencies.filter((t) => t > HTTP_SLA_TIMEOUT_MS).length,
    rejected503,
    peakQueueDepth: peakDepth,
    jobP95Ms: Math.round(endToEndLatencies[Math.floor(endToEndLatencies.length * 0.95)]),
    totalDrainMs: Math.round(totalMs),
  };
}

```

**Check this part.** Fast durable enqueue simulation (2ms DB write) queue.push({ id: idx, enqueuedAt: performance.now() }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · console.log('Simulating 40 requests in 200ms (200 req/s) against 4 workers @ 60ms/job (~66 jobs/s):\n');.** Add this immediately after the preceding part in `sync-vs-async-queues-brokers-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-sync-vs-async-queues-brokers-0180
console.log('Simulating 40 requests in 200ms (200 req/s) against 4 workers @ 60ms/job (~66 jobs/s):\n');
const syncStats = await runSynchronousMode();
const asyncStats = await runQueuedMode(100);
const backpressureStats = await runQueuedMode(15);

console.table([syncStats, asyncStats, backpressureStats]);
```

**Check this part.** console.log('Simulating 40 requests in 200ms (200 req/s) against 4 workers @ 60ms/job (~66 jobs/s):\n'); const syncStats = await runSynchronousMode(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-sync-vs-async-queues-brokers-0180" file="sync-vs-async-queues-brokers-lab.mjs" title="Complete sync-vs-async-queues-brokers-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// queue-load-leveling.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node queue-load-leveling.mjs

import { performance } from 'node:perf_hooks';

const BURST_SIZE = 40;
const ARRIVAL_SPAN_MS = 200; // 40 requests arrive in 200ms (200 req/s burst)
const JOB_WORK_MS = 60;      // Each PDF parse takes 60ms of processing time
const WORKER_CONCURRENCY = 4; // Max 4 jobs processed in parallel (~66 jobs/s capacity)
const HTTP_SLA_TIMEOUT_MS = 250; // API gateway times out requests > 250ms

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Simulates a fixed-capacity backend resource (e.g., 4 CPU cores / 4 parser slots)
class BoundedProcessor {
  constructor(concurrency) {
    this.concurrency = concurrency;
    this.active = 0;
    this.waiters = [];
  }

  async runJob() {
    if (this.active >= this.concurrency) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      await sleep(JOB_WORK_MS);
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

async function runSynchronousMode() {
  const processor = new BoundedProcessor(WORKER_CONCURRENCY);
  const latencies = [];
  let timeouts = 0;

  const start = performance.now();
  const requests = Array.from({ length: BURST_SIZE }, async (_, idx) => {
    await sleep((idx / BURST_SIZE) * ARRIVAL_SPAN_MS);
    const reqStart = performance.now();

    // Synchronous handler waits for the heavy job before replying to HTTP client
    await processor.runJob();

    const elapsed = performance.now() - reqStart;
    latencies.push(elapsed);
    if (elapsed > HTTP_SLA_TIMEOUT_MS) timeouts += 1;
  });

  await Promise.all(requests);
  const totalMs = performance.now() - start;
  latencies.sort((a, b) => a - b);

  return {
    mode: 'SYNCHRONOUS',
    httpP50Ms: Math.round(latencies[Math.floor(latencies.length * 0.5)]),
    httpP95Ms: Math.round(latencies[Math.floor(latencies.length * 0.95)]),
    httpTimeouts: timeouts,
    totalDrainMs: Math.round(totalMs),
  };
}

async function runQueuedMode(maxQueueDepth = 100) {
  const queue = [];
  const httpLatencies = [];
  const endToEndLatencies = [];
  let rejected503 = 0;
  let peakDepth = 0;
  let completed = 0;

  let resolveAllDone;
  const allDone = new Promise((resolve) => {
    resolveAllDone = resolve;
  });

  // Start bounded worker pool
  let activeWorkers = 0;
  function pump() {
    while (activeWorkers < WORKER_CONCURRENCY && queue.length > 0) {
      const job = queue.shift();
      activeWorkers += 1;
      sleep(JOB_WORK_MS).then(() => {
        activeWorkers -= 1;
        endToEndLatencies.push(performance.now() - job.enqueuedAt);
        completed += 1;
        if (completed === BURST_SIZE - rejected503) {
          resolveAllDone();
        } else {
          pump();
        }
      });
    }
  }

  const start = performance.now();
  const requests = Array.from({ length: BURST_SIZE }, async (_, idx) => {
    await sleep((idx / BURST_SIZE) * ARRIVAL_SPAN_MS);
    const reqStart = performance.now();

    // Bounded backpressure check
    if (queue.length >= maxQueueDepth) {
      rejected503 += 1;
      httpLatencies.push(performance.now() - reqStart);
      return;
    }

    // Fast durable enqueue simulation (2ms DB write)
    await sleep(2);
    queue.push({ id: idx, enqueuedAt: performance.now() });
    if (queue.length > peakDepth) peakDepth = queue.length;

    httpLatencies.push(performance.now() - reqStart);
    pump();
  });

  await Promise.all(requests);
  await allDone;

  const totalMs = performance.now() - start;
  httpLatencies.sort((a, b) => a - b);
  endToEndLatencies.sort((a, b) => a - b);

  return {
    mode: `ASYNC_QUEUE (maxDepth=${maxQueueDepth})`,
    httpP50Ms: Math.round(httpLatencies[Math.floor(httpLatencies.length * 0.5)]),
    httpP95Ms: Math.round(httpLatencies[Math.floor(httpLatencies.length * 0.95)]),
    httpTimeouts: httpLatencies.filter((t) => t > HTTP_SLA_TIMEOUT_MS).length,
    rejected503,
    peakQueueDepth: peakDepth,
    jobP95Ms: Math.round(endToEndLatencies[Math.floor(endToEndLatencies.length * 0.95)]),
    totalDrainMs: Math.round(totalMs),
  };
}

console.log('Simulating 40 requests in 200ms (200 req/s) against 4 workers @ 60ms/job (~66 jobs/s):\n');
const syncStats = await runSynchronousMode();
const asyncStats = await runQueuedMode(100);
const backpressureStats = await runQueuedMode(15);

console.table([syncStats, asyncStats, backpressureStats]);
```
::::
Run the simulation:

```bash
node queue-load-leveling.mjs
```

Expected output (timings vary slightly by machine load):

```text
Simulating 40 requests in 200ms (200 req/s) against 4 workers @ 60ms/job (~66 jobs/s):

┌─────────┬──────────────────────────────┬───────────┬───────────┬──────────────┬─────────────┬────────────────┬──────────┬──────────────┐
│ (index) │ mode                         │ httpP50Ms │ httpP95Ms │ httpTimeouts │ rejected503 │ peakQueueDepth │ jobP95Ms │ totalDrainMs │
├─────────┼──────────────────────────────┼───────────┼───────────┼──────────────┼─────────────┼────────────────┼──────────┼──────────────┤
│ 0       │ 'SYNCHRONOUS'                │ 266       │ 445       │ 21           │ undefined   │ undefined      │ undefined│ 646          │
│ 1       │ 'ASYNC_QUEUE (maxDepth=100)' │ 3         │ 4         │ 0            │ 0           │ 28             │ 455      │ 652          │
│ 2       │ 'ASYNC_QUEUE (maxDepth=15)'  │ 3         │ 4         │ 0            │ 13          │ 15             │ 275      │ 460          │
└─────────┴──────────────────────────────┴───────────┴───────────┴──────────────┴─────────────┴────────────────┴──────────┴──────────────┘
```

Study what the numbers reveal:

- **Total drain time is identical (~650 ms)** between synchronous and async queue modes—a queue does not magically make PDF parsing faster!
- **HTTP experience transforms completely**: Synchronous mode breaches the 250 ms HTTP SLA on over half of the burst (21 timeouts). Async queue mode responds in **3–4 ms** with **zero timeouts**, while holding a peak backlog of 28 jobs and draining smoothly.
- **Backpressure (`maxDepth=15`)**: When queue depth is capped to protect tail latency, the system sheds 13 excess requests cleanly with `503` while keeping `jobP95Ms` bounded (~275 ms) instead of letting wait times grow unboundedly.

---

## Common Mistakes and Production Failure Scenarios

1. **Passing Giant Payloads Inside Queue Messages**: Storing a 10 MB PDF as a Base64 string inside a Redis job payload or PostgreSQL JSONB column bloats broker RAM and WAL logs. Instead, store the file in S3 object storage and pass only a **claim check** (the `document_id` and `object_key`) through the queue.
2. **Returning `200 OK` With Stale Expectations**: When switching an endpoint from synchronous to asynchronous, document clearly in the API contract that the resource enters `QUEUED` (or return `202 Accepted` with a status URL) so clients poll or subscribe via Server-Sent Events rather than assuming `extractedText` is immediately populated.
3. **Unbounded Worker Concurrency**: Spawning a new worker coroutine for every row returned by `SELECT * FROM jobs` without a `LIMIT` or concurrency semaphore recreates the exact same memory spike you tried to avoid.
4. **Ignoring Queue Depth and Oldest-Job Age**: CPU and HTTP latency can look completely green while a broken worker leaves 50,000 jobs piling up silently in the queue. Always alert on *queue lag* (age of the oldest runnable job).

---

## Exercises and Knowledge Checks

1. **Boundary Classification**: For an e-commerce checkout endpoint `POST /api/v1/orders`, classify each step as synchronous or asynchronous and justify why: (a) validating item stock and reserving inventory, (b) charging the customer's payment token, (c) generating a branded PDF invoice, (d) sending a confirmation email, (e) updating the analytics data warehouse.
2. **Little's Law Calculation**: Your PDF ingestion pool has 5 workers, each taking an average of 400 ms per PDF. What is your maximum sustainable ingestion rate in docs/sec? If a tenant bulk-uploads 500 PDFs in 10 seconds, what is the peak queue depth and roughly how long will the 500th PDF wait?
3. **Experiment Modification**: Modify `queue-load-leveling.mjs` so `JOB_WORK_MS` is randomized between 20 ms and 150 ms (reflecting real PDFs of varying page counts) and add a `queueAgeMaxMs` metric measuring the longest time any job spent waiting before a worker picked it up.

---

## References and Further Reading

- [System Design Primer: Asynchronism and Message Queues](https://github.com/donnemartin/system-design-primer)
- [Enterprise Integration Patterns: Claim Check Pattern](https://www.enterpriseintegrationpatterns.com/patterns/messaging/StoreInLibrary.html)
- [BullMQ Documentation](https://docs.bullmq.io/)
- [AWS Architecture Blog: Avoiding Insurmountable Queue Backlogs](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/)
