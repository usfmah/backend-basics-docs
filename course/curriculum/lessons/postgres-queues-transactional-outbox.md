## Prerequisites and Learning Objectives

Before starting this lesson, review [Delivery Guarantees, Acknowledgments, Backoff, Idempotency, and DLQs](/lesson/delivery-guarantees-retries-dlq), [Transactions, ACID Guarantees, and MVCC Internals](/lesson/transactions-acid-mvcc), and [Isolation Levels, Concurrency Anomalies, Locks, and Deadlocks](/lesson/isolation-locking-deadlocks).

By the end of this lesson, you will be able to:

- Explain the **dual-write problem** between PostgreSQL and an external message broker and eliminate it with the **Transactional Outbox** pattern.
- Implement concurrent, lock-free job claiming in PostgreSQL using `SELECT ... FOR UPDATE SKIP LOCKED` inside an atomic `UPDATE ... RETURNING` statement.
- Recover cleanly from crashed workers using **visibility timeouts (leases)** without trapping jobs in `PROCESSING` forever.
- Prevent slow, paused, or zombie workers from overwriting fresh state after their lease expires using **monotonic fencing tokens** (`attempts`).
- Index a PostgreSQL job table with a **partial index** so polling stays $O(\log K)$ over active jobs rather than scanning millions of completed rows.

---

## The Motivating Engineering Problem: Dual Writes and Zombie Workers

Suppose your API server needs to mark a document as uploaded in PostgreSQL **and** enqueue a background extraction job in an external broker like Redis or RabbitMQ. Consider the two naive orderings:

1. **Commit PostgreSQL first, then enqueue in Redis**: PostgreSQL commits `status = 'QUEUED'`. One millisecond later—before the Redis `LPUSH` completes—the Node.js process crashes or the network to Redis drops. Now PostgreSQL says the document is `QUEUED`, Redis knows nothing about it, and the user stares at an eternal spinner.
2. **Enqueue in Redis first, then commit PostgreSQL**: Redis accepts `job_42`, and a fast worker immediately starts reading `doc_42` from PostgreSQL—*before* the API transaction has committed (or worse, the API transaction rolls back due to a constraint violation). The worker sees no row or stale data and fails with a phantom error.

Because PostgreSQL and Redis do not share a single atomic transaction boundary, any code that writes to both independently suffers from the **dual-write problem**.

Even if you keep the queue inside PostgreSQL, two more concurrency traps wait in production:

- **Duplicate Claims**: Two workers query `SELECT id FROM documents WHERE status = 'QUEUED' LIMIT 1` at the same millisecond and both receive `doc_42`. Both parse the same PDF simultaneously.
- **Zombie Worker Corruption**: Worker A claims `doc_42` with a 60-second lease. Worker A hits a 90-second pause (a heavy garbage-collection freeze, OS swap thrash, or stalled S3 read). At second 60, the lease expires; Worker B legitimately reclaims `doc_42`, extracts the text cleanly, and marks it `INDEXED`. At second 90, Worker A wakes up, its S3 read times out, and it blindly runs `UPDATE documents SET status = 'FAILED' WHERE id = 'doc_42'`—**silently destroying Worker B's valid `INDEXED` document!**

Every single one of these bugs has a clean, mathematically sound solution in PostgreSQL.

---

## Solving Dual Writes: The Transactional Outbox Pattern

::::visualization{id="trace-transactional-outbox" kind="queue" title="Database commit, outbox relay, and worker delivery"}
::::

The **Transactional Outbox** pattern eliminates dual writes by relying on a single ACID guarantee you already have: **writes to two tables (or columns) inside one PostgreSQL transaction either both commit or both roll back.**

There are two ways to apply it:

1. **Dedicated Outbox Table (When Bridging to External Brokers or Webhooks)**: Inside the same `BEGIN ... COMMIT` that updates your domain table, insert a row into `outbox_events` (or `webhook_deliveries`, which DocuFlow builds in Module 10). A background relay polls the outbox table and forwards events to Redis, Kafka, or customer webhook URLs with at-least-once delivery.
2. **Embedded State-Machine Queue (When PostgreSQL *Is* the Job Queue)**: When the worker processes rows directly from PostgreSQL—as in DocuFlow's document ingestion pipeline—the upload finalization transaction sets `status = 'QUEUED'` and `next_run_at = now()` on the `documents` row itself. There is literally no second system to go out of sync!

```mermaid
sequenceDiagram
    participant API as "API Handler"
    participant PG as "PostgreSQL (Single ACID Tx)"
    participant Relay as "Worker / Outbox Relay"
    participant Ext as "External System (S3 / Webhook / Broker)"

    API->>PG: "BEGIN"
    API->>PG: "UPDATE documents SET status = 'QUEUED', next_run_at = now()"
    API->>PG: "INSERT INTO outbox_events (...) (if bridging externally)"
    API->>PG: "COMMIT (Atomic: both succeed or neither exists)"
    PG-->>API: "Committed"
    Relay->>PG: "Claim runnable row (FOR UPDATE SKIP LOCKED)"
    Relay->>Ext: "Perform work / publish message (at-least-once)"
    Relay->>PG: "Mark completed (fenced UPDATE)"
```

---

## Atomic Job Claiming with `FOR UPDATE SKIP LOCKED`

How do 10 competing worker instances claim distinct jobs from PostgreSQL without blocking each other or double-claiming the same row?

Let's trace what happens under three SQL approaches:

### Approach 1: Plain `SELECT` Followed by `UPDATE` (Broken)

```sql
-- BROKEN under concurrency!
SELECT id FROM documents WHERE status = 'QUEUED' ORDER BY next_run_at LIMIT 1;
-- Worker 1 and Worker 2 BOTH read doc_42 here!
UPDATE documents SET status = 'PROCESSING' WHERE id = 'doc_42';
```

Under PostgreSQL's default `READ COMMITTED` isolation (see [Isolation Levels, Concurrency Anomalies, Locks, and Deadlocks](/lesson/isolation-locking-deadlocks)), two workers see the exact same committed row and both claim `doc_42`.

### Approach 2: `SELECT ... FOR UPDATE` (Serialized / Slow)

Adding `FOR UPDATE` acquires an exclusive row-level lock on `doc_42`. Worker 2 no longer double-claims `doc_42`—instead, Worker 2 **blocks and waits** until Worker 1 commits! With 10 workers, 9 workers sit idle waiting on row 1 instead of grabbing rows 2 through 10.

### Approach 3: `SELECT ... FOR UPDATE SKIP LOCKED` (Concurrent & Lock-Free)

PostgreSQL's `SKIP LOCKED` clause tells the executor: *"If a matching row is already locked by another active transaction, do not wait for it—skip straight to the next unlocked matching row."*

Combined with an atomic `UPDATE ... RETURNING`, a single SQL round trip claims a job, increments its attempt counter, sets its lease expiration, and returns the claimed row:

```sql
UPDATE documents
SET
  status = 'PROCESSING',
  attempts = attempts + 1,
  lease_expires_at = now() + interval '60 seconds',
  next_run_at = now() + interval '60 seconds',
  updated_at = now()
WHERE id = (
  SELECT id
  FROM documents
  WHERE (
    (status = 'QUEUED' AND next_run_at <= now())
    OR (status = 'PROCESSING' AND lease_expires_at <= now())
  )
  ORDER BY next_run_at ASC, id ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING id, workspace_id, object_key, mime_type, attempts;
```

Walk carefully through why every single line of this query matters:

1. **Short-Lived Transaction**: Never hold a PostgreSQL transaction open while downloading from S3 or parsing a 10 MB PDF! This single `UPDATE` commits in ~1 millisecond, immediately releasing the row lock and database connection back to the pool.
2. **Claiming Fresh and Expired Jobs**: A row is eligible if it is `QUEUED` and its `next_run_at` backoff timer has arrived, **or** if it is `PROCESSING` and a crashed worker's `lease_expires_at` has passed.
3. **Deterministic Ordering**: `ORDER BY next_run_at ASC, id ASC` processes the oldest due jobs first (FIFO fairness) and breaks ties deterministically.
4. **Concurrency Safety**: Because the inner `SELECT` locks the candidate row with `FOR UPDATE SKIP LOCKED`, 20 workers hitting this query at the exact same microsecond grab 20 distinct documents with zero lock waits and zero deadlocks.

---

## Leases (Visibility Timeouts) and Attempt Fencing Tokens

Once the claiming `UPDATE` commits, the row is in `PROCESSING` with `lease_expires_at = now() + 60 seconds` and `attempts = 1`.

- **Happy Path**: Worker A downloads the file, extracts text in 1.2 seconds, and writes the final result.
- **Crash Path**: Worker A dies from `SIGKILL` or a kernel panic. For 60 seconds the row stays invisible (`lease_expires_at > now()`). At second 60, `lease_expires_at <= now()` becomes true, so Worker B automatically reclaims the row, incrementing `attempts` to `2` and setting a fresh 60-second lease.

### Stopping the Zombie Worker with Monotonic Fencing

Now revisit the **Zombie Worker** failure from the opening section. Worker A didn't die—it merely froze for 90 seconds. Worker B already reclaimed the job (`attempts = 2`) and marked it `INDEXED`. When Worker A wakes up at second 90, it still holds `attempt = 1` in its local JavaScript variable!

We defeat the zombie worker with a **monotonic fencing token**: the `attempts` integer incremented atomically on every claim. Every completion or failure write from a worker MUST prove it still owns the current lease epoch:

```sql
UPDATE documents
SET
  extracted_text = $3,
  page_count = $4,
  status = 'INDEXED',
  lease_expires_at = NULL,
  last_error = NULL,
  updated_at = now()
WHERE id = $1
  AND attempts = $2
  AND status = 'PROCESSING';
```

Look at what happens when Worker A wakes up and executes its fenced write with `$2 = 1`:

```mermaid
sequenceDiagram
    participant WA as "Worker A (Slow / Stalled)"
    participant PG as "PostgreSQL (documents row)"
    participant WB as "Worker B (Healthy)"

    WA->>PG: "Claim job -> status=PROCESSING, attempts=1, lease=+60s"
    Note over WA: "GC pause / stalled I/O for 90 seconds!"
    Note over PG: "At t=60s, lease_expires_at <= now()"
    WB->>PG: "Reclaim job -> status=PROCESSING, attempts=2, lease=+60s"
    WB->>PG: "Fenced UPDATE (WHERE id=doc_1 AND attempts=2 AND status='PROCESSING')"
    PG-->>WB: "rowCount = 1 (status is now INDEXED)"
    Note over WA: "At t=90s, Worker A wakes up with stale error!"
    WA->>PG: "Fenced UPDATE (WHERE id=doc_1 AND attempts=1 AND status='PROCESSING')"
    PG-->>WA: "rowCount = 0 (STALE WRITE REJECTED!)"
```

Because the row now has `attempts = 2` and `status = 'INDEXED'`, Worker A's `WHERE` clause matches **0 rows** (`result.rowCount === 0`). Worker A logs a `lease_lost` warning and discards its stale result. Even if Worker B is *still* running (`status = 'PROCESSING'`, `attempts = 2`), Worker A's `attempts = 1` predicate still fails to match!

Fencing tokens are a universal distributed-systems primitive (formalized by Martin Kleppmann in *How to Do Distributed Locking*): whenever a lock or lease can expire, the storage layer itself must validate a monotonically increasing epoch token on every write.

---

## Partial Indexes and MVCC Maintenance for PostgreSQL Queues

Imagine DocuFlow has grown to 5,000,000 `INDEXED` documents and 12 `QUEUED` documents. If workers run the claim query every second without an index—or with a full-table index on `next_run_at`—PostgreSQL wastes enormous I/O scanning millions of finished rows.

A **partial index** indexes *only* the tiny subset of rows that workers actually care about:

```sql
CREATE INDEX idx_documents_runnable
  ON documents (next_run_at ASC)
  WHERE status IN ('QUEUED', 'PROCESSING');
```

When a document transitions from `PROCESSING` to `INDEXED` or `FAILED`, PostgreSQL removes it from `idx_documents_runnable` (during index cleanup/vacuum). Even with 5,000,000 indexed documents, the runnable index stays just a few kilobytes in RAM, so polling takes well under 1 millisecond!

### Operational Limits of PostgreSQL Queues

Because PostgreSQL uses MVCC (see [Transactions, ACID Guarantees, and MVCC Internals](/lesson/transactions-acid-mvcc)), every `UPDATE` on a job row writes a new tuple version and leaves the previous version as a *dead tuple* until `AUTOVACUUM` reclaims the space:

- At **10 to 1,000 jobs/sec**, PostgreSQL `SKIP LOCKED` with a partial index and standard autovacuum is extraordinarily reliable, simple, and fast.
- At **10,000+ jobs/sec** with aggressive polling across dozens of worker nodes, constant row updates create table/index bloat and WAL write amplification that can steal IOPS from user-facing queries. At that scale—or when you need sub-5 ms push dispatch—you move high-churn job scheduling to a dedicated queue like Redis/BullMQ (which we study in the very next lesson) while optionally keeping a transactional outbox in PostgreSQL.

---

## Executable Local Experiment: Simulating `SKIP LOCKED`, Lease Expiry, and Fencing

Let's prove both concurrency isolation and zombie-worker fencing in a runnable Node.js 24 simulation that models PostgreSQL's row lock table, visibility timeout, and fenced `UPDATE` semantics faithfully.

Create `lease-fencing-sim.mjs`:

**Build `lease-fencing-sim.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · lease-fencing-sim.mjs.** Add this immediately after the preceding part in `lease-fencing-sim.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-postgres-queues-transactional-outbox-0200
// lease-fencing-sim.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node lease-fencing-sim.mjs

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SimulatedPostgresQueue {
  constructor() {
    this.rows = new Map();
    this.rowLocks = new Set(); // Simulates active FOR UPDATE row locks
  }

  insertQueued(id, payload) {
    this.rows.set(id, {
      id,
      payload,
      status: 'QUEUED',
      attempts: 0,
      nextRunAt: Date.now(),
      leaseExpiresAt: null,
      extractedText: null,
      lastError: null,
    });
  }

```

**Check this part.** Dependencies: Node.js 24 built-ins only Run: node lease-fencing-sim.mjs Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-postgres-queues-transactional-outbox-0200-practice-1" type="testing-challenge" title="Verify the failure boundary in lease-fencing-sim.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `lease-fencing-sim.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · Atomic UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING ...** Add this immediately after the preceding part in `lease-fencing-sim.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-postgres-queues-transactional-outbox-0200
  // Atomic UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING ...
  claimNext(leaseMs = 120) {
    const now = Date.now();
    const candidates = [...this.rows.values()]
      .filter((row) => {
        if (this.rowLocks.has(row.id)) return false; // SKIP LOCKED
        if (row.status === 'QUEUED' && row.nextRunAt <= now) return true;
        if (row.status === 'PROCESSING' && row.leaseExpiresAt !== null && row.leaseExpiresAt <= now) {
          return true;
        }
        return false;
      })
      .sort((a, b) => a.nextRunAt - b.nextRunAt || a.id.localeCompare(b.id));

    const target = candidates[0];
    if (!target) return null;

    // Acquire row lock, mutate, commit, release lock atomically
    this.rowLocks.add(target.id);
    try {
      target.status = 'PROCESSING';
      target.attempts += 1;
      target.leaseExpiresAt = now + leaseMs;
      target.nextRunAt = now + leaseMs;
      return { id: target.id, payload: target.payload, attempts: target.attempts };
    } finally {
      this.rowLocks.delete(target.id);
    }
  }

```

**Check this part.** Atomic UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING ... claimNext(leaseMs = 120) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · Fenced completion write: WHERE id=$1 AND attempts=$2 AND status='PROCESSING'.** Add this immediately after the preceding part in `lease-fencing-sim.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-postgres-queues-transactional-outbox-0200
  // Fenced completion write: WHERE id=$1 AND attempts=$2 AND status='PROCESSING'
  completeFenced(id, expectedAttempt, extractedText) {
    const row = this.rows.get(id);
    if (!row || row.attempts !== expectedAttempt || row.status !== 'PROCESSING') {
      return { rowCount: 0 };
    }
    row.status = 'INDEXED';
    row.extractedText = extractedText;
    row.leaseExpiresAt = null;
    row.lastError = null;
    return { rowCount: 1 };
  }

  // Fenced failure write: WHERE id=$1 AND attempts=$2 AND status='PROCESSING'
  failFenced(id, expectedAttempt, errorMessage) {
    const row = this.rows.get(id);
    if (!row || row.attempts !== expectedAttempt || row.status !== 'PROCESSING') {
      return { rowCount: 0 };
    }
    row.status = 'FAILED';
    row.lastError = errorMessage;
    row.leaseExpiresAt = null;
    return { rowCount: 1 };
  }
}

```

**Check this part.** Fenced completion write: WHERE id=$1 AND attempts=$2 AND status='PROCESSING' completeFenced(id, expectedAttempt, extractedText) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-postgres-queues-transactional-outbox-0200-practice-2" type="testing-challenge" title="Verify the failure boundary in lease-fencing-sim.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `lease-fencing-sim.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · console.log('=== Scenario 1: 5 Competing Workers Claiming 5 Jobs ===');.** Add this immediately after the preceding part in `lease-fencing-sim.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-postgres-queues-transactional-outbox-0200
console.log('=== Scenario 1: 5 Competing Workers Claiming 5 Jobs ===');
const db1 = new SimulatedPostgresQueue();
for (let i = 1; i <= 5; i += 1) {
  db1.insertQueued(`doc_${i}`, `content_${i}`);
}

const claims = await Promise.all(
  Array.from({ length: 7 }, async (_, workerIdx) => {
    const job = db1.claimNext(500);
    return { worker: `worker_${workerIdx + 1}`, claimed: job ? job.id : null, attempt: job?.attempts ?? null };
  }),
);
console.table(claims);

const claimedIds = claims.map((c) => c.claimed).filter(Boolean);
console.log('Unique jobs claimed:', new Set(claimedIds).size, 'Total claims:', claimedIds.length);

console.log('\n=== Scenario 2: Lease Expiry & Zombie Worker Fencing ===');
const db2 = new SimulatedPostgresQueue();
db2.insertQueued('doc_critical', 'Quarterly Financial Report');

// 1. Worker A claims doc_critical with a short 80ms lease
const claimA = db2.claimNext(80);
console.log('[t=0ms]   Worker A claimed:', claimA);

```

**Check this part.** console.log('=== Scenario 1: 5 Competing Workers Claiming 5 Jobs ==='); const db1 = new SimulatedPostgresQueue(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · 2. Worker A stalls for 160ms (exceeds 80ms lease).** Add this immediately after the preceding part in `lease-fencing-sim.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-postgres-queues-transactional-outbox-0200
// 2. Worker A stalls for 160ms (exceeds 80ms lease)
const workerAWork = (async () => {
  await sleep(160);
  const res = db2.failFenced(claimA.id, claimA.attempts, 'ETIMEDOUT from stalled Worker A');
  console.log('[t=160ms] Worker A woke up and tried stale FAILED write -> rowCount:', res.rowCount);
})();

// 3. At t=100ms, lease has expired; Worker B reclaims and succeeds
await sleep(100);
const claimB = db2.claimNext(80);
console.log('[t=100ms] Worker B reclaimed expired lease:', claimB);
const resB = db2.completeFenced(claimB.id, claimB.attempts, 'Extracted: Quarterly Financial Report');
console.log('[t=110ms] Worker B fenced INDEXED write -> rowCount:', resB.rowCount);

await workerAWork;
console.log('\nFinal authoritative database row:');
console.log(db2.rows.get('doc_critical'));
```

**Check this part.** 2. Worker A stalls for 160ms (exceeds 80ms lease) const workerAWork = (async () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-postgres-queues-transactional-outbox-0200" file="lease-fencing-sim.mjs" title="Complete lease-fencing-sim.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// lease-fencing-sim.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node lease-fencing-sim.mjs

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SimulatedPostgresQueue {
  constructor() {
    this.rows = new Map();
    this.rowLocks = new Set(); // Simulates active FOR UPDATE row locks
  }

  insertQueued(id, payload) {
    this.rows.set(id, {
      id,
      payload,
      status: 'QUEUED',
      attempts: 0,
      nextRunAt: Date.now(),
      leaseExpiresAt: null,
      extractedText: null,
      lastError: null,
    });
  }

  // Atomic UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING ...
  claimNext(leaseMs = 120) {
    const now = Date.now();
    const candidates = [...this.rows.values()]
      .filter((row) => {
        if (this.rowLocks.has(row.id)) return false; // SKIP LOCKED
        if (row.status === 'QUEUED' && row.nextRunAt <= now) return true;
        if (row.status === 'PROCESSING' && row.leaseExpiresAt !== null && row.leaseExpiresAt <= now) {
          return true;
        }
        return false;
      })
      .sort((a, b) => a.nextRunAt - b.nextRunAt || a.id.localeCompare(b.id));

    const target = candidates[0];
    if (!target) return null;

    // Acquire row lock, mutate, commit, release lock atomically
    this.rowLocks.add(target.id);
    try {
      target.status = 'PROCESSING';
      target.attempts += 1;
      target.leaseExpiresAt = now + leaseMs;
      target.nextRunAt = now + leaseMs;
      return { id: target.id, payload: target.payload, attempts: target.attempts };
    } finally {
      this.rowLocks.delete(target.id);
    }
  }

  // Fenced completion write: WHERE id=$1 AND attempts=$2 AND status='PROCESSING'
  completeFenced(id, expectedAttempt, extractedText) {
    const row = this.rows.get(id);
    if (!row || row.attempts !== expectedAttempt || row.status !== 'PROCESSING') {
      return { rowCount: 0 };
    }
    row.status = 'INDEXED';
    row.extractedText = extractedText;
    row.leaseExpiresAt = null;
    row.lastError = null;
    return { rowCount: 1 };
  }

  // Fenced failure write: WHERE id=$1 AND attempts=$2 AND status='PROCESSING'
  failFenced(id, expectedAttempt, errorMessage) {
    const row = this.rows.get(id);
    if (!row || row.attempts !== expectedAttempt || row.status !== 'PROCESSING') {
      return { rowCount: 0 };
    }
    row.status = 'FAILED';
    row.lastError = errorMessage;
    row.leaseExpiresAt = null;
    return { rowCount: 1 };
  }
}

console.log('=== Scenario 1: 5 Competing Workers Claiming 5 Jobs ===');
const db1 = new SimulatedPostgresQueue();
for (let i = 1; i <= 5; i += 1) {
  db1.insertQueued(`doc_${i}`, `content_${i}`);
}

const claims = await Promise.all(
  Array.from({ length: 7 }, async (_, workerIdx) => {
    const job = db1.claimNext(500);
    return { worker: `worker_${workerIdx + 1}`, claimed: job ? job.id : null, attempt: job?.attempts ?? null };
  }),
);
console.table(claims);

const claimedIds = claims.map((c) => c.claimed).filter(Boolean);
console.log('Unique jobs claimed:', new Set(claimedIds).size, 'Total claims:', claimedIds.length);

console.log('\n=== Scenario 2: Lease Expiry & Zombie Worker Fencing ===');
const db2 = new SimulatedPostgresQueue();
db2.insertQueued('doc_critical', 'Quarterly Financial Report');

// 1. Worker A claims doc_critical with a short 80ms lease
const claimA = db2.claimNext(80);
console.log('[t=0ms]   Worker A claimed:', claimA);

// 2. Worker A stalls for 160ms (exceeds 80ms lease)
const workerAWork = (async () => {
  await sleep(160);
  const res = db2.failFenced(claimA.id, claimA.attempts, 'ETIMEDOUT from stalled Worker A');
  console.log('[t=160ms] Worker A woke up and tried stale FAILED write -> rowCount:', res.rowCount);
})();

// 3. At t=100ms, lease has expired; Worker B reclaims and succeeds
await sleep(100);
const claimB = db2.claimNext(80);
console.log('[t=100ms] Worker B reclaimed expired lease:', claimB);
const resB = db2.completeFenced(claimB.id, claimB.attempts, 'Extracted: Quarterly Financial Report');
console.log('[t=110ms] Worker B fenced INDEXED write -> rowCount:', resB.rowCount);

await workerAWork;
console.log('\nFinal authoritative database row:');
console.log(db2.rows.get('doc_critical'));
```
::::
Run the script:

```bash
node lease-fencing-sim.mjs
```

Expected output:

```text
=== Scenario 1: 5 Competing Workers Claiming 5 Jobs ===
┌─────────┬────────────┬─────────┬─────────┐
│ (index) │ worker     │ claimed │ attempt │
├─────────┼────────────┼─────────┼─────────┤
│ 0       │ 'worker_1' │ 'doc_1' │ 1       │
│ 1       │ 'worker_2' │ 'doc_2' │ 1       │
│ 2       │ 'worker_3' │ 'doc_3' │ 1       │
│ 3       │ 'worker_4' │ 'doc_4' │ 1       │
│ 4       │ 'worker_5' │ 'doc_5' │ 1       │
│ 5       │ 'worker_6' │ null    │ null    │
│ 6       │ 'worker_7' │ null    │ null    │
└─────────┴────────────┴─────────┴─────────┘
Unique jobs claimed: 5 Total claims: 5

=== Scenario 2: Lease Expiry & Zombie Worker Fencing ===
[t=0ms]   Worker A claimed: { id: 'doc_critical', payload: 'Quarterly Financial Report', attempts: 1 }
[t=100ms] Worker B reclaimed expired lease: { id: 'doc_critical', payload: 'Quarterly Financial Report', attempts: 2 }
[t=110ms] Worker B fenced INDEXED write -> rowCount: 1
[t=160ms] Worker A woke up and tried stale FAILED write -> rowCount: 0

Final authoritative database row:
{
  id: 'doc_critical',
  payload: 'Quarterly Financial Report',
  status: 'INDEXED',
  attempts: 2,
  nextRunAt: ...,
  leaseExpiresAt: null,
  extractedText: 'Extracted: Quarterly Financial Report',
  lastError: null
}
```

Worker A's stale failure write returned `rowCount: 0`, leaving Worker B's valid `INDEXED` result completely intact.

---

## Common Mistakes and Production Failure Scenarios

1. **Holding a Transaction Open During External I/O**: Running `BEGIN`, `SELECT ... FOR UPDATE SKIP LOCKED`, then calling S3 and parsing a PDF for 10 seconds before `COMMIT` ties up a PostgreSQL connection for 10 seconds per worker and blocks `VACUUM` from cleaning dead tuples across the entire database. Always use the two-transaction lease pattern: short `UPDATE` to claim -> do slow work outside DB -> short fenced `UPDATE` to finish.
2. **Omitting `status = 'PROCESSING'` or `attempts = $2` on Completion**: Checking only `WHERE id = $1` invites zombie worker corruption. Checking only `WHERE id = $1 AND status = 'PROCESSING'` still allows Worker A to overwrite Worker B while Worker B is actively processing attempt 2! You need **both** `attempts = $2` and `status = 'PROCESSING'`.
3. **Choosing a Lease Shorter Than Legitimate P99 Job Duration**: If large 10 MB PDFs legitimately take 45 seconds to parse, setting a 30-second lease guarantees that large PDFs will be reclaimed mid-parse, creating unnecessary duplicate work (and eventually exhausting `maxAttempts`). Set your lease comfortably above your job timeout (e.g., 20 s parse timeout inside a 60 s lease) or implement periodic **lease heartbeats** for multi-minute jobs.
4. **Polling Every 10 Milliseconds When the Queue Is Empty**: Aggressive tight loops burn database CPU doing empty index probes. Poll every 500–1,000 ms (or pair a 1,000 ms fallback poll with PostgreSQL `LISTEN`/`NOTIFY` for instant wakeups) and immediately drain consecutive jobs without sleeping while the queue is non-empty.

---

## Exercises and Knowledge Checks

1. **SQL Bug Hunt**: A developer writes:
   ```sql
   UPDATE documents SET status = 'INDEXED', extracted_text = $2
   WHERE id = $1 AND status = 'PROCESSING';
   ```
   Trace a concrete timeline with Worker A (attempt 1) and Worker B (attempt 2) where this query allows Worker A to commit a stale or partial result while Worker B is still running.
2. **Partial Index Reasoning**: Explain why `WHERE status IN ('QUEUED', 'PROCESSING')` is dramatically smaller and faster than indexing `(status, next_run_at)` across the entire `documents` table once 99.9% of rows are `INDEXED`.
3. **Lease Heartbeat Extension**: Extend `lease-fencing-sim.mjs` with a `renewLeaseFenced(id, expectedAttempt, extraMs)` method that extends `leaseExpiresAt` only if `attempts === expectedAttempt && status === 'PROCESSING'`, and prove that a healthy slow job survives while a crashed worker's lease still expires.

---

## References and Further Reading

- [PostgreSQL Documentation: The Locking Clause (`FOR UPDATE SKIP LOCKED`)](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [PostgreSQL Documentation: Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
- [Martin Kleppmann: How to Do Distributed Locking (Fencing Tokens)](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- [Microservices Patterns: Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html)
