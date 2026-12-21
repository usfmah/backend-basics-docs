## Prerequisites and Learning Objectives

Before starting this lesson, review [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox) and [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems).

By the end of this lesson, you will be able to:

- Explain how **Redis-backed job queues** (specifically **BullMQ**) represent job states using Redis Hashes, Lists, Sorted Sets, and Streams.
- Explain why BullMQ relies on **server-side Lua scripts** to execute multi-key job state transitions atomically without race conditions.
- Trace how BullMQ's **lock duration**, **automatic lock renewal**, and **stalled-job recovery** work—and why blocking the Node.js event loop breaks lock renewal.
- Compare **in-process worker concurrency** against **sandboxed child processes** for I/O-bound versus CPU-bound jobs.
- Configure Redis safely for queues (`maxmemory-policy noeviction`, RDB vs. AOF persistence, and bounded job retention) and decide when BullMQ outperforms PostgreSQL `SKIP LOCKED` and vice versa.

---

## The Motivating Engineering Problem

PostgreSQL `FOR UPDATE SKIP LOCKED` is an outstanding work queue for hundreds or even a few thousand jobs per second, especially when job creation must be strictly atomic with relational writes. Yet as workloads evolve, teams hit four constraints where a dedicated in-memory queue shines:

1. **Sub-5 ms Dispatch Without Polling Load**: Polling PostgreSQL every 50 ms across 30 worker containers generates 600 queries/sec even when the queue is completely empty.
2. **High-Churn Throughput & MVCC Bloat**: Pushing 15,000 ephemeral jobs/second (image thumbnails, webhook retries, email sends, analytics enrichment) through a PostgreSQL table generates massive dead-tuple churn and WAL volume that competes with customer-facing OLTP queries.
3. **Rich Scheduling Primitives**: Many products need per-tenant rate limiting ("max 20 jobs/sec per API key"), prioritized queues, repeatable cron jobs, delayed execution to the millisecond, and parent-child job dependency trees (flows).
4. **Live Progress Events**: Streaming real-time job lifecycle events (`waiting`, `active`, `progress`, `completed`, `failed`) across distributed processes without polling tables.

In the Node.js ecosystem, **BullMQ** (built on **Redis**) is the industry standard for solving these workloads. To use it reliably—and avoid subtle production outages—you must understand how it actually works inside Redis.

---

## BullMQ Under the Hood: Redis Data Structures

Redis is an in-memory key-value data structure server whose core command loop executes on a **single thread**. Every Redis command runs to completion before the next command starts.

BullMQ maps a single logical queue (say, `document-ingestion`) onto a family of namespaced Redis keys under the prefix `bull:document-ingestion:*`:

```mermaid
flowchart LR
    Prod["Producer (Queue.add)"] --> LuaAdd["Lua Script: addJob"]
    LuaAdd --> Hash["Hash: bull:docs:<id> (data, opts, attemptsMade)"]
    LuaAdd --> Wait["List: bull:docs:wait (FIFO ready jobs)"]
    LuaAdd --> Delayed["ZSET: bull:docs:delayed (score = runAt timestamp)"]
    Wait --> LuaMove["Lua Script: moveToActive"]
    Delayed -->|Due timestamp reached| Wait
    LuaMove --> Active["List: bull:docs:active"]
    LuaMove --> Lock["String: bull:docs:<id>:lock (token + PX TTL)"]
    Active --> Worker["BullMQ Worker"]
    Worker -->|Success: moveToFinished| Completed["ZSET: bull:docs:completed"]
    Worker -->|Permanent/Exhausted: moveToFinished| Failed["ZSET: bull:docs:failed"]
    Worker -->|Transient retry: moveToDelayed| Delayed
```

Let's inspect the exact role of each Redis data structure:

| Redis Key Pattern | Redis Type | Role in BullMQ | Time Complexity |
| :--- | :--- | :--- | :--- |
| `bull:<q>:id` | String (counter) | Monotonic auto-incrementing job ID generator (`INCR`). | $O(1)$ |
| `bull:<q>:<jobId>` | Hash | Stores serialized JSON `data`, `opts`, `attemptsMade`, `timestamp`, `processedOn`, `finishedOn`, `returnvalue`, and `stacktrace`. | $O(1)$ per field |
| `bull:<q>:wait` | List | FIFO queue of immediately runnable job IDs (`RPUSH` / `LPOP`). | $O(1)$ |
| `bull:<q>:active` | List | Job IDs currently leased by running workers. | $O(1)$ push / $O(N)$ remove |
| `bull:<q>:delayed` | Sorted Set (ZSET) | Delayed and retrying jobs, scored by exact Unix epoch timestamp in milliseconds. | $O(\log N)$ |
| `bull:<q>:prioritized` | Sorted Set (ZSET) | Priority-queued jobs scored by priority rank. | $O(\log N)$ |
| `bull:<q>:<jobId>:lock` | String with `PX` TTL | Per-job lease token proving which worker currently owns the active job. | $O(1)$ |
| `bull:<q>:completed` / `:failed` | Sorted Set (ZSET) | Finished or dead-lettered job IDs scored by completion timestamp. | $O(\log N)$ |
| `bull:<q>:events` | Stream (`XADD`) | Event stream powering `QueueEvents` listeners across processes. | $O(1)$ |
| `bull:<q>:marker` | Sorted Set (ZSET) | Blocking wakeup marker (`BZPOPMIN`) so idle workers wake instantly when a job arrives—zero wasteful polling! | $O(\log N)$ |

### Job State Machine

```mermaid
stateDiagram-v2
    [*] --> waiting: "Queue.add() (immediate)"
    [*] --> delayed: "Queue.add({ delay })"
    delayed --> waiting: "Delay timestamp reached"
    waiting --> active: "Worker claims + acquires lock"
    active --> completed: "Processor resolves"
    active --> delayed: "Processor throws (attempts < max)"
    active --> waiting: "Lock expired (stalled recovery)"
    active --> failed: "Attempts exhausted / UnrecoverableError / maxStalledCount"
    completed --> [*]
    failed --> [*]
```

---

## Why Lua Scripts Are Essential for Atomicity

Suppose a worker wants to claim the next waiting job using separate Redis commands from Node.js:

1. `LPOP bull:docs:wait` -> returns `"42"`
2. `LPUSH bull:docs:active "42"`
3. `SET bull:docs:42:lock "token-abc" PX 30000`
4. `HSET bull:docs:42 processedOn 1730000000`

What happens if the Node.js worker crashes right after step 1? Job `42` was popped off `wait`, never pushed to `active`, and is **permanently lost**!

Redis solves this via embedded **Lua scripting** (`EVAL` / `EVALSHA`). Because Redis is single-threaded, an entire Lua script executes **atomically** as one indivisible command—no other client can observe intermediate state or interleave commands while the script runs.

BullMQ loads pre-compiled Lua scripts into Redis on startup for every state transition (`addStandardJob`, `moveToActive`, `extendLock`, `moveToFinished`, `moveStalledJobsToWait`). When a worker calls `moveToActive`, Redis pops the job ID from `wait`, pushes it to `active`, creates the `lock` key with `PX lockDuration`, updates `processedOn`, emits a stream event, and returns the job Hash—all inside a single atomic round trip!

---

## Stalled-Job Detection, Lock Renewal, and the Event-Loop Trap

Just like PostgreSQL leases in Lesson 54, BullMQ protects against crashed workers using per-job **locks**:

- When a worker claims job `42`, Redis sets `bull:docs:42:lock = <workerToken>` with a TTL of **`lockDuration`** (default: `30,000 ms`).
- While the job executes, the BullMQ worker automatically runs a background timer every **`lockRenewTime`** (default: `lockDuration / 2`, i.e., `15,000 ms`) that sends an `extendLock` Lua script refreshing the TTL—*only if the stored token still matches `<workerToken>`* (this token acts as BullMQ's fencing guard!).
- Periodically (every `stalledInterval`, default `30,000 ms`), a worker executes the `moveStalledJobsToWait` Lua script. It scans `bull:docs:active` for any job whose `:lock` key has expired (no longer exists in Redis):
  - If `stalledCount < maxStalledCount` (default `1`), the script moves the job back to `wait` so another worker can recover it.
  - If `stalledCount >= maxStalledCount`, the script moves the job straight to `failed` with `"job stalled more than allowable limit"`—preventing a job that repeatedly OOM-kills workers from crashing your entire fleet forever!

### The Critical Node.js Trap: Starving Your Own Lock Renewal

Here is the #1 bug teams hit when running BullMQ in Node.js:

Suppose `lockDuration` is `30s` and your worker processor runs a synchronous CPU-heavy function (such as parsing a complex PDF or compressing a huge buffer) that blocks the Node.js event loop for **35 seconds**.

What happens?

1. At `t = 15s`, BullMQ's `setInterval` lock-renewal timer is due—**but the main thread is blocked**, so the callback cannot execute!
2. At `t = 30s`, Redis expires `bull:docs:42:lock`.
3. At `t = 31s`, Worker B detects job `42` is stalled, moves it back to `wait`, and starts running job `42` a **second time**!
4. At `t = 35s`, Worker A finally finishes, tries `moveToFinished` with its expired token, and gets rejected with `Missing lock for job 42. moveToFinished`!

This is why understanding **worker concurrency vs. sandboxed processors** is vital.

---

## Worker Concurrency vs. Sandboxed Processors

BullMQ gives you two orthogonal scaling knobs on a `Worker`:

1. **`concurrency: N` (Single Event Loop)**:
   ```ts
   new Worker('document-ingestion', processJob, { connection, concurrency: 10 });
   ```
   A single Node.js process pulls up to `10` active jobs simultaneously and multiplexes them on the same event loop.
   - **Ideal for I/O-bound jobs**: sending webhooks, calling S3, querying PostgreSQL, calling external REST APIs. Memory overhead is tiny.
   - **Dangerous for CPU-bound jobs**: one synchronous 5-second CPU parse stalls all 10 jobs and risks expiring every active lock.
2. **Sandboxed Processors (Separate Child Processes / Worker Threads)**:
   ```ts
   new Worker('document-ingestion', '/path/to/compiled-processor.js', {
     connection,
     concurrency: 4,
     useWorkerThreads: true, // or child_process fork by default
   });
   ```
   Instead of passing a function, you pass a file path. BullMQ spawns isolated worker threads or OS child processes to execute the processor while keeping the parent event loop completely free to renew Redis locks on time. If a malformed PDF crashes a child process, the parent catches the exit cleanly and fails only that single job.

---

## Redis Persistence, Eviction, and Memory Pitfalls

Running BullMQ on a Redis instance configured like a cache is a classic production disaster. Keep four rules non-negotiable:

1. **`maxmemory-policy noeviction` (Mandatory!)**: Cache Redis instances typically use `allkeys-lru` or `volatile-lru` to evict old keys when RAM fills up. If Redis evicts a BullMQ `wait` list, job Hash, or lock key, your queue silently corrupts or loses jobs! **Always set `maxmemory-policy noeviction`** on queue Redis instances, and never share the same Redis eviction policy between a cache and a job queue.
2. **Persistence Trade-Offs (RDB vs. AOF)**:
   - **RDB snapshots** save point-in-time dumps every N minutes. If Redis crashes between snapshots, every job enqueued since the last snapshot is lost.
   - **AOF (Append-Only File)** logs every write command. With `appendfsync everysec` (the practical production default), a sudden power loss loses at most ~1 second of enqueued jobs while keeping throughput high. `appendfsync always` gives maximum durability at a steep disk-fsync latency penalty.
3. **Bounded Job Retention (`removeOnComplete` / `removeOnFail`)**: By default, BullMQ keeps completed and failed job Hashes in Redis RAM forever! Under 500 jobs/sec, Redis runs out of memory in hours and begins rejecting `Queue.add` calls (`OOM command not allowed`). Always bound retention:
   ```ts
   defaultJobOptions: {
     removeOnComplete: { age: 3600, count: 1000 }, // keep max 1h or 1000 jobs
     removeOnFail: { age: 7 * 24 * 3600, count: 5000 }, // keep failed for DLQ inspection
   }
   ```
4. **No ACID Transactionality with PostgreSQL**: Because Redis is separate from PostgreSQL, calling `await queue.add(...)` after `await db.query(...)` reintroduces the dual-write risk from Lesson 54 unless you either (a) use a PostgreSQL transactional outbox relay that enqueues into BullMQ, or (b) run a periodic reconciliation sweeper that re-enqueues any `QUEUED` PostgreSQL rows older than a threshold.

---

## PostgreSQL `SKIP LOCKED` vs. Redis/BullMQ: Engineering Comparison

| Dimension | PostgreSQL `FOR UPDATE SKIP LOCKED` | Redis + BullMQ |
| :--- | :--- | :--- |
| **Transactionality with App Data** | Native single-DB ACID commit (zero dual-write) | Separate store (needs outbox or reconciler for strict zero-loss) |
| **Durability** | Full PostgreSQL WAL + synchronous disk fsync | RAM-first + AOF (`everysec` <= 1s window) or RDB |
| **Dispatch Latency** | ~100–1,000 ms (poll) or ~10 ms (`LISTEN/NOTIFY`) | **< 5 ms** via blocking markers |
| **Peak Throughput** | ~100 – 5,000 jobs/sec (bounded by MVCC/WAL) | **10,000 – 100,000+ jobs/sec** |
| **Querying & Joins** | Full SQL (`JOIN workspaces`, filter by tenant/status) | Key-based inspection only (hard to run ad-hoc tenant queries) |
| **Advanced Features** | Build yourself (delays, priorities, retries, DLQ table) | Built-in (rate limiters, priorities, cron, parent-child flows, progress events) |
| **Operational Overhead** | Zero extra infrastructure | Dedicated `noeviction` Redis + memory monitoring + AOF tuning |

**Rule of thumb**: Start with PostgreSQL `SKIP LOCKED` when your workload is under ~1,000 jobs/sec and tightly coupled to relational state (like DocuFlow's document ingestion and webhook delivery). Adopt Redis + BullMQ when you need high-throughput bursts, sub-10 ms dispatch, per-tenant rate limiting, complex job flows, or isolation of heavy queue churn from your primary database.

---

## Executable Local Experiment: Tracing BullMQ's Redis Structures and Atomic Lua Transitions

Before connecting to a live Redis 7 container in [Standalone Lab: Building a BullMQ Document Worker and Comparing Queue Architectures](/lesson/lab-bullmq-worker-comparison), let's run a zero-dependency Node.js 24 simulator that implements BullMQ's exact Redis key structures (`wait` list, `active` list, `delayed` sorted set, `failed` sorted set, job Hashes, and TTL locks) and atomic Lua-style transitions—including stalled-job recovery when a worker stalls past `lockDuration`!

Create `bullmq-lua-model.mjs`:

**Build `bullmq-lua-model.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 7 · bullmq-lua-model.mjs.** Add this immediately after the preceding part in `bullmq-lua-model.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-redis-queues-bullmq-architecture-0191
// bullmq-lua-model.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node bullmq-lua-model.mjs

import { randomUUID } from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class MiniRedisBullMQ {
  constructor(queueName) {
    this.prefix = `bull:${queueName}`;
    this.nextId = 0;
    this.hashes = new Map();     // bull:<q>:<id> -> Hash
    this.wait = [];              // List: bull:<q>:wait
    this.active = [];            // List: bull:<q>:active
    this.delayed = [];           // ZSET: [{ id, score: runAtMs }]
    this.completed = [];         // ZSET: [{ id, score: finishedAt }]
    this.failed = [];            // ZSET: [{ id, score: finishedAt }]
    this.locks = new Map();      // bull:<q>:<id>:lock -> { token, expiresAt }
  }

```

**Check this part.** Dependencies: Node.js 24 built-ins only Run: node bullmq-lua-model.mjs Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-redis-queues-bullmq-architecture-0191-practice-1" type="testing-challenge" title="Verify the failure boundary in bullmq-lua-model.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `bullmq-lua-model.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 7 · Atomic Lua Script 1: addJob.** Add this immediately after the preceding part in `bullmq-lua-model.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-redis-queues-bullmq-architecture-0191
  // Atomic Lua Script 1: addJob
  luaAddJob(name, data, opts = {}) {
    const id = String(++this.nextId);
    const now = Date.now();
    const jobHash = {
      id,
      name,
      data: JSON.stringify(data),
      attempts: opts.attempts ?? 3,
      attemptsMade: 0,
      stalledCount: 0,
      maxStalledCount: opts.maxStalledCount ?? 1,
      timestamp: now,
      failedReason: null,
    };
    this.hashes.set(`${this.prefix}:${id}`, jobHash);

    if (opts.delayMs && opts.delayMs > 0) {
      this.delayed.push({ id, score: now + opts.delayMs });
      this.delayed.sort((a, b) => a.score - b.score);
    } else {
      this.wait.push(id);
    }
    return id;
  }

```

**Check this part.** Atomic Lua Script 1: addJob luaAddJob(name, data, opts = {}) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 7 · Atomic Lua Script 2: promoteDelayedJobs.** Add this immediately after the preceding part in `bullmq-lua-model.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-redis-queues-bullmq-architecture-0191
  // Atomic Lua Script 2: promoteDelayedJobs
  luaPromoteDelayed() {
    const now = Date.now();
    let promoted = 0;
    while (this.delayed.length > 0 && this.delayed[0].score <= now) {
      const { id } = this.delayed.shift();
      this.wait.push(id);
      promoted += 1;
    }
    return promoted;
  }

  // Atomic Lua Script 3: moveToActive (pop wait -> push active -> set lock with PX)
  luaMoveToActive(lockDurationMs) {
    this.luaPromoteDelayed();
    const id = this.wait.shift();
    if (!id) return null;

    const token = randomUUID().slice(0, 8);
    this.active.push(id);
    this.locks.set(`${this.prefix}:${id}:lock`, {
      token,
      expiresAt: Date.now() + lockDurationMs,
    });

    const job = this.hashes.get(`${this.prefix}:${id}`);
    job.attemptsMade += 1;
    return { job: { ...job, data: JSON.parse(job.data) }, token };
  }

```

**Check this part.** Atomic Lua Script 2: promoteDelayedJobs while (this.delayed.length > 0 && this.delayed[0].score <= now) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 7 · Atomic Lua Script 4: moveToFinished (fenced by lock token!).** Add this immediately after the preceding part in `bullmq-lua-model.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-redis-queues-bullmq-architecture-0191
  // Atomic Lua Script 4: moveToFinished (fenced by lock token!)
  luaMoveToFinished(id, token, outcome, reason = null) {
    const lockKey = `${this.prefix}:${id}:lock`;
    const lock = this.locks.get(lockKey);
    const now = Date.now();

    if (!lock || lock.token !== token || lock.expiresAt <= now) {
      throw new Error(`Missing or expired lock for job ${id} (token=${token})`);
    }

    this.locks.delete(lockKey);
    const idx = this.active.indexOf(id);
    if (idx !== -1) this.active.splice(idx, 1);

    const job = this.hashes.get(`${this.prefix}:${id}`);
    if (outcome === 'completed') {
      this.completed.push({ id, score: now });
      return 'COMPLETED';
    }

    job.failedReason = reason;
    if (job.attemptsMade < job.attempts) {
      const backoffMs = 40 * 2 ** (job.attemptsMade - 1);
      this.delayed.push({ id, score: now + backoffMs });
      this.delayed.sort((a, b) => a.score - b.score);
      return `RETRY_DELAYED_${backoffMs}ms`;
    }

```

**Check this part.** Atomic Lua Script 4: moveToFinished (fenced by lock token!) luaMoveToFinished(id, token, outcome, reason = null) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-redis-queues-bullmq-architecture-0191-practice-2" type="testing-challenge" title="Verify the failure boundary in bullmq-lua-model.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `bullmq-lua-model.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 7 · this.failed.push({ id, score: now });.** Add this immediately after the preceding part in `bullmq-lua-model.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-redis-queues-bullmq-architecture-0191
    this.failed.push({ id, score: now });
    return 'FAILED_DLQ';
  }

  // Atomic Lua Script 5: moveStalledJobsToWait
  luaRecoverStalled() {
    const now = Date.now();
    const recovered = [];
    const stalledFailed = [];

    for (const id of [...this.active]) {
      const lockKey = `${this.prefix}:${id}:lock`;
      const lock = this.locks.get(lockKey);
      if (!lock || lock.expiresAt <= now) {
        this.locks.delete(lockKey);
        this.active.splice(this.active.indexOf(id), 1);
        const job = this.hashes.get(`${this.prefix}:${id}`);
        job.stalledCount += 1;
        if (job.stalledCount > job.maxStalledCount) {
          job.failedReason = 'job stalled more than allowable limit';
          this.failed.push({ id, score: now });
          stalledFailed.push(id);
        } else {
          this.wait.push(id);
          recovered.push(id);
        }
      }
    }
    return { recovered, stalledFailed };
  }

```

**Check this part.** this.failed.push({ id, score: now }); Atomic Lua Script 5: moveStalledJobsToWait Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 7 · wait: [...this.wait],.** Add this immediately after the preceding part in `bullmq-lua-model.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-redis-queues-bullmq-architecture-0191
  snapshot() {
    return {
      wait: [...this.wait],
      active: [...this.active],
      delayed: this.delayed.map((d) => d.id),
      completed: this.completed.map((c) => c.id),
      failed: this.failed.map((f) => f.id),
      activeLocks: [...this.locks.keys()],
    };
  }
}

const redis = new MiniRedisBullMQ('docs');

const j1 = redis.luaAddJob('extract-pdf', { docId: 'doc_1' }, { attempts: 3 });
const j2 = redis.luaAddJob('extract-pdf', { docId: 'doc_2' }, { attempts: 2, delayMs: 50 });
console.log('1. Initial Redis keys after Queue.add:', redis.snapshot());

// Worker A claims job 1 with an 80ms lock, then blocks event loop for 110ms (no lock renewal!)
const lease1 = redis.luaMoveToActive(80);
console.log('2. Worker A claimed job 1:', { id: lease1.job.id, token: lease1.token, state: redis.snapshot() });

await sleep(110); // Lock expires AND delayed job 2 becomes due

const stallCheck = redis.luaRecoverStalled();
console.log('3. Stalled-job sweep ran:', stallCheck, redis.snapshot());

```

**Check this part.** active: [...this.active], delayed: this.delayed.map((d) => d.id), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 7 · Worker A wakes up and tries to complete job 1 with its expired token.** Add this immediately after the preceding part in `bullmq-lua-model.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-redis-queues-bullmq-architecture-0191
// Worker A wakes up and tries to complete job 1 with its expired token
try {
  redis.luaMoveToFinished(lease1.job.id, lease1.token, 'completed');
} catch (err) {
  console.log('4. Stale Worker A rejected by lock token:', err.message);
}

// Healthy Worker B claims recovered job 1 and delayed job 2
const lease1b = redis.luaMoveToActive(200);
console.log('5. Worker B finished recovered job 1 ->', redis.luaMoveToFinished(lease1b.job.id, lease1b.token, 'completed'));

const lease2 = redis.luaMoveToActive(200);
console.log('6. Worker B hit transient error on job 2 ->', redis.luaMoveToFinished(lease2.job.id, lease2.token, 'failed', 'S3_503'));

await sleep(60);
const lease2b = redis.luaMoveToActive(200);
console.log('7. Worker B exhausted attempts on job 2 ->', redis.luaMoveToFinished(lease2b.job.id, lease2b.token, 'failed', 'S3_503'));

console.log('8. Final Redis key snapshot:', redis.snapshot());
```

**Check this part.** Worker A wakes up and tries to complete job 1 with its expired token redis.luaMoveToFinished(lease1.job.id, lease1.token, 'completed'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-redis-queues-bullmq-architecture-0191" file="bullmq-lua-model.mjs" title="Complete bullmq-lua-model.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// bullmq-lua-model.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node bullmq-lua-model.mjs

import { randomUUID } from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class MiniRedisBullMQ {
  constructor(queueName) {
    this.prefix = `bull:${queueName}`;
    this.nextId = 0;
    this.hashes = new Map();     // bull:<q>:<id> -> Hash
    this.wait = [];              // List: bull:<q>:wait
    this.active = [];            // List: bull:<q>:active
    this.delayed = [];           // ZSET: [{ id, score: runAtMs }]
    this.completed = [];         // ZSET: [{ id, score: finishedAt }]
    this.failed = [];            // ZSET: [{ id, score: finishedAt }]
    this.locks = new Map();      // bull:<q>:<id>:lock -> { token, expiresAt }
  }

  // Atomic Lua Script 1: addJob
  luaAddJob(name, data, opts = {}) {
    const id = String(++this.nextId);
    const now = Date.now();
    const jobHash = {
      id,
      name,
      data: JSON.stringify(data),
      attempts: opts.attempts ?? 3,
      attemptsMade: 0,
      stalledCount: 0,
      maxStalledCount: opts.maxStalledCount ?? 1,
      timestamp: now,
      failedReason: null,
    };
    this.hashes.set(`${this.prefix}:${id}`, jobHash);

    if (opts.delayMs && opts.delayMs > 0) {
      this.delayed.push({ id, score: now + opts.delayMs });
      this.delayed.sort((a, b) => a.score - b.score);
    } else {
      this.wait.push(id);
    }
    return id;
  }

  // Atomic Lua Script 2: promoteDelayedJobs
  luaPromoteDelayed() {
    const now = Date.now();
    let promoted = 0;
    while (this.delayed.length > 0 && this.delayed[0].score <= now) {
      const { id } = this.delayed.shift();
      this.wait.push(id);
      promoted += 1;
    }
    return promoted;
  }

  // Atomic Lua Script 3: moveToActive (pop wait -> push active -> set lock with PX)
  luaMoveToActive(lockDurationMs) {
    this.luaPromoteDelayed();
    const id = this.wait.shift();
    if (!id) return null;

    const token = randomUUID().slice(0, 8);
    this.active.push(id);
    this.locks.set(`${this.prefix}:${id}:lock`, {
      token,
      expiresAt: Date.now() + lockDurationMs,
    });

    const job = this.hashes.get(`${this.prefix}:${id}`);
    job.attemptsMade += 1;
    return { job: { ...job, data: JSON.parse(job.data) }, token };
  }

  // Atomic Lua Script 4: moveToFinished (fenced by lock token!)
  luaMoveToFinished(id, token, outcome, reason = null) {
    const lockKey = `${this.prefix}:${id}:lock`;
    const lock = this.locks.get(lockKey);
    const now = Date.now();

    if (!lock || lock.token !== token || lock.expiresAt <= now) {
      throw new Error(`Missing or expired lock for job ${id} (token=${token})`);
    }

    this.locks.delete(lockKey);
    const idx = this.active.indexOf(id);
    if (idx !== -1) this.active.splice(idx, 1);

    const job = this.hashes.get(`${this.prefix}:${id}`);
    if (outcome === 'completed') {
      this.completed.push({ id, score: now });
      return 'COMPLETED';
    }

    job.failedReason = reason;
    if (job.attemptsMade < job.attempts) {
      const backoffMs = 40 * 2 ** (job.attemptsMade - 1);
      this.delayed.push({ id, score: now + backoffMs });
      this.delayed.sort((a, b) => a.score - b.score);
      return `RETRY_DELAYED_${backoffMs}ms`;
    }

    this.failed.push({ id, score: now });
    return 'FAILED_DLQ';
  }

  // Atomic Lua Script 5: moveStalledJobsToWait
  luaRecoverStalled() {
    const now = Date.now();
    const recovered = [];
    const stalledFailed = [];

    for (const id of [...this.active]) {
      const lockKey = `${this.prefix}:${id}:lock`;
      const lock = this.locks.get(lockKey);
      if (!lock || lock.expiresAt <= now) {
        this.locks.delete(lockKey);
        this.active.splice(this.active.indexOf(id), 1);
        const job = this.hashes.get(`${this.prefix}:${id}`);
        job.stalledCount += 1;
        if (job.stalledCount > job.maxStalledCount) {
          job.failedReason = 'job stalled more than allowable limit';
          this.failed.push({ id, score: now });
          stalledFailed.push(id);
        } else {
          this.wait.push(id);
          recovered.push(id);
        }
      }
    }
    return { recovered, stalledFailed };
  }

  snapshot() {
    return {
      wait: [...this.wait],
      active: [...this.active],
      delayed: this.delayed.map((d) => d.id),
      completed: this.completed.map((c) => c.id),
      failed: this.failed.map((f) => f.id),
      activeLocks: [...this.locks.keys()],
    };
  }
}

const redis = new MiniRedisBullMQ('docs');

const j1 = redis.luaAddJob('extract-pdf', { docId: 'doc_1' }, { attempts: 3 });
const j2 = redis.luaAddJob('extract-pdf', { docId: 'doc_2' }, { attempts: 2, delayMs: 50 });
console.log('1. Initial Redis keys after Queue.add:', redis.snapshot());

// Worker A claims job 1 with an 80ms lock, then blocks event loop for 110ms (no lock renewal!)
const lease1 = redis.luaMoveToActive(80);
console.log('2. Worker A claimed job 1:', { id: lease1.job.id, token: lease1.token, state: redis.snapshot() });

await sleep(110); // Lock expires AND delayed job 2 becomes due

const stallCheck = redis.luaRecoverStalled();
console.log('3. Stalled-job sweep ran:', stallCheck, redis.snapshot());

// Worker A wakes up and tries to complete job 1 with its expired token
try {
  redis.luaMoveToFinished(lease1.job.id, lease1.token, 'completed');
} catch (err) {
  console.log('4. Stale Worker A rejected by lock token:', err.message);
}

// Healthy Worker B claims recovered job 1 and delayed job 2
const lease1b = redis.luaMoveToActive(200);
console.log('5. Worker B finished recovered job 1 ->', redis.luaMoveToFinished(lease1b.job.id, lease1b.token, 'completed'));

const lease2 = redis.luaMoveToActive(200);
console.log('6. Worker B hit transient error on job 2 ->', redis.luaMoveToFinished(lease2.job.id, lease2.token, 'failed', 'S3_503'));

await sleep(60);
const lease2b = redis.luaMoveToActive(200);
console.log('7. Worker B exhausted attempts on job 2 ->', redis.luaMoveToFinished(lease2b.job.id, lease2b.token, 'failed', 'S3_503'));

console.log('8. Final Redis key snapshot:', redis.snapshot());
```
::::
Run it:

```bash
node bullmq-lua-model.mjs
```

Expected output:

```text
1. Initial Redis keys after Queue.add: {
  wait: [ '1' ],
  active: [],
  delayed: [ '2' ],
  completed: [],
  failed: [],
  activeLocks: []
}
2. Worker A claimed job 1: {
  id: '1',
  token: '...',
  state: { wait: [], active: [ '1' ], delayed: [ '2' ], completed: [], failed: [], activeLocks: [ 'bull:docs:1:lock' ] }
}
3. Stalled-job sweep ran: { recovered: [ '1' ], stalledFailed: [] } {
  wait: [ '1' ],
  active: [],
  delayed: [ '2' ],
  completed: [],
  failed: [],
  activeLocks: []
}
4. Stale Worker A rejected by lock token: Missing or expired lock for job 1 (token=...)
5. Worker B finished recovered job 1 -> COMPLETED
6. Worker B hit transient error on job 2 -> RETRY_DELAYED_40ms
7. Worker B exhausted attempts on job 2 -> FAILED_DLQ
8. Final Redis key snapshot: {
  wait: [],
  active: [],
  delayed: [],
  completed: [ '1' ],
  failed: [ '2' ],
  activeLocks: []
}
```

Every single Redis key transition—`wait`, `active`, `delayed`, `completed`, `failed`, lock token fencing, and stalled recovery—is now completely transparent.

---

## Common Mistakes and Production Failure Scenarios

1. **Sharing a Cache Redis (`allkeys-lru`) with BullMQ**: Under memory pressure, Redis silently evicts queue metadata keys, breaking stalled-job recovery and dropping pending jobs. Always run BullMQ on a Redis instance configured with `maxmemory-policy noeviction`.
2. **Leaving `removeOnComplete` Unset**: Millions of finished job Hashes accumulate in RAM until Redis rejects writes with `OOM`. Always bound `removeOnComplete` and `removeOnFail`.
3. **Ignoring `maxRetriesPerRequest: null` on BullMQ Connections**: BullMQ uses blocking Redis commands (`BZPOPMIN`) for its worker connections. Standard `ioredis` clients default to `maxRetriesPerRequest: 20`, which throws errors on blocking worker connections during transient Redis failovers. BullMQ requires `maxRetriesPerRequest: null` on Worker connections.
4. **Running CPU-Bound Parsers Inside High-Concurrency Event-Loop Workers**: Running `concurrency: 20` on a CPU-bound PDF parser starves BullMQ's lock-renewal timers and triggers endless stalled-job retries. Isolate CPU-bound jobs in `worker_threads` or BullMQ sandboxed child processes.

---

## Exercises and Knowledge Checks

1. **Eviction Failure Analysis**: Explain step by step what happens if Redis has `maxmemory-policy volatile-lru` and evicts `bull:docs:42:lock` while Worker A is actively processing job `42`.
2. **Stalled Crash Loop**: Why does BullMQ enforce `maxStalledCount` (default `1`) instead of retrying stalled jobs indefinitely? Give a concrete scenario where an infinite stalled retry loop takes down an entire worker cluster.
3. **Architecture Decision**: A startup builds two background features: (a) sending a transactional webhook whenever a PostgreSQL `invoices` row transitions to `PAID` (~5/sec), and (b) resizing 200,000 user-uploaded photos per hour into 4 thumbnail sizes with per-plan rate limits. Which queue architecture fits each feature best, and why?

---

## References and Further Reading

- [BullMQ Official Architecture & Guide](https://docs.bullmq.io/)
- [BullMQ: Going to Production (Redis Configuration & `noeviction`)](https://docs.bullmq.io/guide/going-to-production)
- [Redis Documentation: Persistence (RDB and AOF)](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [Redis Documentation: Scripting with Lua](https://redis.io/docs/latest/develop/interact/programmability/eval-intro/)
