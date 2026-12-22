## Prerequisites and Learning Objectives

::::visualization{id="trace-worker-lease-crash" kind="queue" title="A worker crash, expired lease, and safe redelivery"}
::::

Before starting this lesson, review [Synchronous vs Asynchronous Workloads, Queues, and Message Brokers](/lesson/sync-vs-async-queues-brokers) and [Idempotency Keys, Conditional Requests, ETags, and API Contracts](/lesson/idempotency-etags-contracts).

By the end of this lesson, you will be able to:

- Distinguish **at-most-once**, **at-least-once**, and **effectively-once** processing semantics and prove why true "exactly-once delivery" is impossible across unreliable networks.
- Design **idempotent consumers** so duplicate job deliveries never corrupt database state or trigger duplicate external side effects.
- Separate **transient errors** (which deserve retries) from **permanent errors** (which must fail immediately) and schedule retries using **exponential backoff with full jitter**.
- Prevent **poison pills** from wedging worker pools by isolating unrecoverable failures in a **Dead-Letter Queue (DLQ)** with rich diagnostic metadata.

---

## The Motivating Engineering Problem

Putting jobs into a durable queue solves HTTP latency, but it introduces distributed failure modes that synchronous code rarely forces you to confront:

- **Scenario 1 (Lost ACK)**: A worker pulls job `doc_77`, downloads the PDF from S3, extracts 40 pages of text, writes it to PostgreSQL, and then the container is killed by an OOM signal 2 milliseconds *before* acknowledging the job to the queue. When the queue sees the worker vanished, it redelivers `doc_77` to another worker. What happens if the job also charged a billing meter or sent an email?
- **Scenario 2 (Retry Storm)**: S3 experiences a 5-second brownout and 300 workers fail simultaneously. All 300 workers sleep for an identical `2000 ms` and slam S3 again at the exact same millisecond, extending a 5-second hiccup into a 30-minute self-inflicted outage.
- **Scenario 3 (Poison Pill)**: A user uploads a corrupted PDF with a broken cross-reference stream that triggers an unhandled parser error. If your worker simply puts the job back at the front of the queue on failure, the same broken file cycles infinitely, burning 100% CPU and starving valid documents behind it.

Reliable background processing requires four deliberate mechanisms: **explicit acknowledgments**, **idempotent consumers**, **jittered exponential backoff**, and **Dead-Letter Queues**.

---

## Delivery Guarantees: Why "Exactly-Once Delivery" Is a Myth

When a queue hands a job to a worker over a network (even localhost TCP), the protocol must decide *when* to consider the job finished and delete it from the queue. That single timing choice creates two fundamental delivery guarantees:

### 1. At-Most-Once Delivery (Auto-Ack Before Execution)

The broker removes the job as soon as it dispatches bytes to the worker.

- **If the worker crashes mid-job**: The job is gone forever.
- **Trade-off**: Zero duplicates, guaranteed data loss under crashes. Acceptable only for expendable metrics or best-effort cache warming.

### 2. At-Least-Once Delivery (Explicit Ack After Execution)

The broker keeps the job locked (invisible to other workers) until the worker finishes processing and sends an explicit **ACK**. If the worker crashes or fails to ACK before a visibility timeout expires, the broker makes the job visible again and delivers it to another worker.

- **If the worker crashes before committing side effects**: The retry cleanly finishes the work. Zero data loss.
- **If the worker crashes *after* committing side effects but *before* the ACK reaches the broker**: The broker cannot tell whether the worker died before or after the work succeeded, so it **must** redeliver. The job runs twice!

```mermaid
sequenceDiagram
    participant Q as "Queue / Broker"
    participant W1 as "Worker 1"
    participant DB as "Downstream State (DB / API)"
    participant W2 as "Worker 2"

    Q->>W1: "Deliver job_42 (attempt 1)"
    W1->>DB: "Apply side effect (SUCCESS)"
    DB-->>W1: "Committed"
    W1--xQ: "ACK lost (Worker 1 crashes or network drops!)"
    Note over Q: "Visibility timeout expires -> broker assumes failure"
    Q->>W2: "Redeliver job_42 (attempt 2)"
    W2->>DB: "Apply side effect AGAIN (Duplicate if not idempotent!)"
```

This is a direct consequence of the **Two Generals Problem** in distributed systems: over an unreliable network, two independent processes (a broker and a worker mutating external state) cannot guarantee simultaneous agreement on whether the last message arrived. Therefore:

> **True "exactly-once delivery" across independent systems does not exist.** What engineers actually build is **Effectively-Once Processing**:
>
> $$\text{Effectively-Once Processing} = \text{At-Least-Once Delivery} + \text{Idempotent Consumer}$$

*(Note: When the queue and the mutated state live in the exact same ACID database—as in DocuFlow's PostgreSQL job table—updating the job status and storing `extracted_text` inside a single SQL statement achieves atomic commit-and-ack for that database alone. Even then, any external side effect like calling S3 or sending a webhook still needs idempotency!)*

---

## Designing Idempotent Consumers

An operation $f(x)$ is **idempotent** if applying it multiple times produces the exact same end state as applying it once: $f(f(x)) = f(x)$.

Three patterns make background consumers idempotent in practice:

### Pattern A: Deterministic Overwrite (Natural Idempotency)

Extracting text from an immutable S3 object and writing `UPDATE documents SET extracted_text = $1, page_count = $2, status = 'INDEXED' WHERE id = $3` is naturally idempotent. Running the same extraction twice overwrites the exact same columns with the exact same text and page count.

### Pattern B: Guarded State Transitions

Include the expected current state in your SQL `WHERE` predicate:

```sql
UPDATE documents
SET extracted_text = $3, page_count = $4, status = 'INDEXED', updated_at = now()
WHERE id = $1
  AND status = 'PROCESSING';
```

If a duplicate delivery arrives after the document is already `INDEXED`, the `UPDATE` matches 0 rows and becomes a safe no-op.

### Pattern C: Idempotency / Deduplication Ledger

For non-idempotent side effects—like incrementing `workspaces.used_bytes`, charging a credit card, or inserting a billing ledger entry—store a unique `event_id` (or `job_id`) in a deduplication table inside the **same database transaction** as the side effect:

```sql
BEGIN;

INSERT INTO processed_jobs (job_id, processed_at)
VALUES ($1, now())
ON CONFLICT (job_id) DO NOTHING;

-- Only execute the side effect if the INSERT inserted 1 row!
-- If rowCount === 0, this job was already applied: COMMIT and ACK immediately.
UPDATE billing_accounts
SET credits_used = credits_used + $2
WHERE workspace_id = $3;

COMMIT;
```

Because both statements execute in one PostgreSQL transaction, it is impossible for `credits_used` to increment without recording `job_id`, and impossible for a duplicate delivery of `job_id` to increment `credits_used` twice.

---

## Error Classification: Transient vs. Permanent Failures

Blindly retrying every exception wastes worker capacity and delays alerting. Every worker must classify caught errors into two categories:

1. **Transient Errors (Retryable)**: Failures caused by temporary environmental conditions that are likely to resolve on their own.
   - Network disconnects (`ECONNRESET`, `ETIMEDOUT`, `EPIPE`, DNS blips).
   - Upstream throttling or temporary unavailability (HTTP `408`, `429 Too Many Requests`, `500`, `502`, `503`, `504`).
   - Database lock contention, serialization failures (`40001`), or connection pool saturation.
2. **Permanent Errors (Non-Retryable)**: Failures caused by invalid input, violated invariants, or application bugs where retrying the identical payload 100 times will fail 100 times.
   - Corrupted PDF bytes, truncated zlib streams, or invalid UTF-8 sequences.
   - Password-encrypted PDFs that cannot be decoded without credentials.
   - Schema validation failures or missing required metadata (`400 Bad Request`, `422 Unprocessable Entity`).
   - S3 `NoSuchKey` when the object was explicitly deleted.

Transient errors schedule a delayed retry up to a strict `maxAttempts` ceiling (for example, 3 or 5 attempts). Permanent errors bypass retries completely and route straight to failure / Dead-Letter handling.

---

## Exponential Backoff and Full Jitter

When a transient error occurs, how long should the worker wait before retrying?

- **Immediate retry (0 ms)**: Hammers an already struggling dependency and exhausts all attempts in 50 ms before a 5-second outage can recover.
- **Fixed delay (e.g., 5 seconds)**: Better, but still puts constant pressure on a degraded downstream service.
- **Pure Exponential Backoff**: Doubles the wait after each attempt, capped at a maximum ceiling:
  $$\text{delay}_{\text{exp}}(a) = \min\left(\text{cap},\ \text{base} \cdot 2^{a - 1}\right)$$
  For `base = 1000 ms` and `cap = 60,000 ms`, attempts wait `1s`, `2s`, `4s`, `8s`, `16s`, `32s`, `60s`.

However, pure exponential backoff has a subtle flaw discovered across large distributed systems (and famously analyzed in AWS's *Exponential Backoff and Jitter* study): if 500 jobs fail together at `t = 0` due to a shared S3 hiccup, all 500 compute the exact same `delay = 2000 ms` and strike S3 in lockstep at `t = 2.00s`, again at `t = 6.00s`, and again at `t = 14.00s`. This synchronized wave is a **thundering herd** (or retry storm).

### Adding Full Jitter

**Full Jitter** randomizes the wait uniformly between `0` and the exponential ceiling:

$$\text{delay}_{\text{full}}(a) = \text{random}\Big(0,\ \min\big(\text{cap},\ \text{base} \cdot 2^{a - 1}\big)\Big)$$

A closely related variant, **Equal Jitter**, keeps half the exponential delay deterministic and randomizes the other half to prevent instant zero-millisecond retries:

$$\text{half} = \frac{\min\big(\text{cap},\ \text{base} \cdot 2^{a - 1}\big)}{2}, \quad \text{delay}_{\text{equal}}(a) = \text{half} + \text{random}(0, \text{half})$$

Both spread the 500 retries smoothly across the entire backoff window so the recovering dependency sees steady, manageable traffic rather than violent periodic spikes.

---

## Poison Pills and Dead-Letter Queues (DLQs)

A **poison pill** is a job that deterministically fails on every worker that touches it—such as a maliciously crafted PDF that causes a parser exception, or a JSON payload missing a field due to a producer bug.

If your queue simply returns failed jobs to the main queue indefinitely, poison pills accumulate until every worker slot is permanently occupied re-failing broken jobs.

A **Dead-Letter Queue (DLQ)** is a secondary durable storage area (a separate queue in RabbitMQ/SQS, a `failed` sorted set in BullMQ, or a `dead_letter_jobs` table in PostgreSQL) where jobs are moved once they either:

1. Encounter a **permanent error**, or
2. Exhaust their **maximum retry attempts** (`attempts >= maxAttempts`) on transient errors.

```mermaid
flowchart TD
    Job["Claimed Job"] --> Exec["Execute Worker Logic"]
    Exec -->|Success| Done["ACK / Mark INDEXED"]
    Exec -->|Error| Classify{"Error Type?"}
    Classify -->|Permanent| DLQ["Move to Dead-Letter Queue (DLQ)"]
    Classify -->|Transient| Check{"attempts < maxAttempts?"}
    Check -->|Yes| Backoff["Compute Exponential Backoff + Jitter"]
    Backoff --> Requeue["Schedule next_run_at (QUEUED)"]
    Check -->|No| DLQ
    DLQ --> Ops["Alert On-Call -> Inspect -> Fix Bug -> Replay"]
```

### What Every DLQ Record Must Capture

A DLQ that stores only `job_id` is nearly useless at 3:00 AM. Always capture:

- `document_id` / `job_id` and `workspace_id` (to know *who* is affected).
- `payload` (or object key reference so operators can reproduce the failure offline).
- `error_code` and `error_message` (classified machine-readable reason + human message).
- `attempts` (how many times it ran).
- `failed_at` (when it entered the DLQ).

Moving a job to the DLQ is **not** silent deletion: production systems alert when DLQ count rises, investigate root cause, deploy a parser fix if needed, and then **replay** affected DLQ rows back into `QUEUED` cleanly.

---

## Executable Local Experiment: Jitter Spread, Idempotency, and DLQ Quarantine

Let's run a self-contained Node.js 24 experiment proving two things:

1. How Full Jitter eliminates synchronized retry spikes compared to deterministic exponential backoff.
2. How an at-least-once consumer handles simulated post-commit crashes (redeliveries), transient errors, and permanent poison pills without double-applying side effects.

Create `retry-jitter-idempotency.mjs`:

**Build `retry-jitter-idempotency.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · retry-jitter-idempotency.mjs.** Add this immediately after the preceding part in `retry-jitter-idempotency.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-delivery-guarantees-retries-dlq-0208
// retry-jitter-idempotency.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node retry-jitter-idempotency.mjs

function deterministicBackoff(attempt, baseMs = 100, capMs = 2000) {
  return Math.min(capMs, baseMs * 2 ** (attempt - 1));
}

function fullJitterBackoff(attempt, baseMs = 100, capMs = 2000) {
  const ceil = deterministicBackoff(attempt, baseMs, capMs);
  return Math.floor(Math.random() * (ceil + 1));
}

function summarizeBuckets(delays, bucketSizeMs = 100) {
  const buckets = new Map();
  for (const d of delays) {
    const b = Math.floor(d / bucketSizeMs) * bucketSizeMs;
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  const peak = Math.max(...buckets.values());
  return { distinctBuckets: buckets.size, maxRetriesInSingle100msWindow: peak };
}

console.log('=== Part 1: Retry Storm Comparison (200 simultaneous failures on attempt 4) ===');
const detDelays = Array.from({ length: 200 }, () => deterministicBackoff(4));
const jitDelays = Array.from({ length: 200 }, () => fullJitterBackoff(4));
console.table([
  { strategy: 'Deterministic Exponential', ...summarizeBuckets(detDelays) },
  { strategy: 'Exponential + Full Jitter', ...summarizeBuckets(jitDelays) },
]);

```

**Check this part.** retry-jitter-idempotency.mjs Dependencies: Node.js 24 built-ins only Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-delivery-guarantees-retries-dlq-0208-practice-1" type="testing-challenge" title="Verify the failure boundary in retry-jitter-idempotency.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `retry-jitter-idempotency.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · - Part 2: At-Least-Once Worker with Idempotent Ledger & DLQ ---.** Add this immediately after the preceding part in `retry-jitter-idempotency.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-delivery-guarantees-retries-dlq-0208
// --- Part 2: At-Least-Once Worker with Idempotent Ledger & DLQ ---

class TransientError extends Error {
  retryable = true;
}
class PermanentError extends Error {
  retryable = false;
}

const MAX_ATTEMPTS = 3;
const processedJobIds = new Set(); // Simulates UNIQUE(job_id) ledger table
const ledgerEntries = [];          // External side effects applied
const dlq = [];                    // Dead-Letter Queue

const jobs = [
  { id: 'job_ok_with_lost_ack', type: 'lost_ack_once', attempts: 0, failCount: 0 },
  { id: 'job_flaky_s3', type: 'transient_twice', attempts: 0, failCount: 0 },
  { id: 'job_corrupt_pdf', type: 'poison_pill', attempts: 0, failCount: 0 },
  { id: 'job_always_503', type: 'transient_forever', attempts: 0, failCount: 0 },
];

function runWorkerTick(job) {
  job.attempts += 1;

  // Idempotent guard: if already recorded in ledger, ACK immediately with no duplicate side effect
  if (processedJobIds.has(job.id)) {
    return { status: 'ACK_IDEMPOTENT_NOOP', attempt: job.attempts };
  }

```

**Check this part.** - Part 2: At-Least-Once Worker with Idempotent Ledger & DLQ --- class TransientError extends Error { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · if (job.type === 'poison_pill') {.** Add this immediately after the preceding part in `retry-jitter-idempotency.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-delivery-guarantees-retries-dlq-0208
  try {
    if (job.type === 'poison_pill') {
      throw new PermanentError('INVALID_PDF_HEADER: missing %PDF- magic bytes');
    }
    if (job.type === 'transient_twice' && job.attempts <= 2) {
      throw new TransientError('S3_503_SLOWDOWN: temporary backend throttle');
    }
    if (job.type === 'transient_forever') {
      throw new TransientError('S3_ETIMEDOUT: socket timed out');
    }

    // Apply side effect + record in idempotency ledger atomically
    processedJobIds.add(job.id);
    ledgerEntries.push({ jobId: job.id, appliedAtAttempt: job.attempts });

    // Simulate worker crashing AFTER side effect committed, BEFORE ACK reached queue
    if (job.type === 'lost_ack_once' && job.attempts === 1) {
      return { status: 'CRASHED_BEFORE_ACK', attempt: job.attempts };
    }

```

**Check this part.** if (job.type === 'poison_pill') { throw new PermanentError('INVALID_PDF_HEADER: missing %PDF- magic bytes'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-delivery-guarantees-retries-dlq-0208-practice-2" type="testing-challenge" title="Verify the failure boundary in retry-jitter-idempotency.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `retry-jitter-idempotency.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · return { status: 'ACK_DONE', attempt: job.attempts };.** Add this immediately after the preceding part in `retry-jitter-idempotency.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-delivery-guarantees-retries-dlq-0208
    return { status: 'ACK_DONE', attempt: job.attempts };
  } catch (err) {
    if (!err.retryable || job.attempts >= MAX_ATTEMPTS) {
      dlq.push({
        jobId: job.id,
        attempts: job.attempts,
        retryable: Boolean(err.retryable),
        reason: err.message,
      });
      return { status: 'MOVED_TO_DLQ', attempt: job.attempts, reason: err.message };
    }
    const delayMs = fullJitterBackoff(job.attempts, 50, 500);
    return { status: 'RETRY_SCHEDULED', attempt: job.attempts, delayMs };
  }
}

console.log('\n=== Part 2: At-Least-Once Delivery + Idempotency + DLQ Trace ===');
const queue = [...jobs];
while (queue.length > 0) {
  const job = queue.shift();
  const outcome = runWorkerTick(job);
  console.log(`${job.id.padEnd(22)} ->`, outcome);
  if (outcome.status === 'RETRY_SCHEDULED' || outcome.status === 'CRASHED_BEFORE_ACK') {
    queue.push(job); // Redelivered by broker
  }
}

console.log('\nApplied side effects (must have ZERO duplicates):');
console.table(ledgerEntries);

```

**Check this part.** return { status: 'ACK_DONE', attempt: job.attempts }; if (!err.retryable || job.attempts >= MAX_ATTEMPTS) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · console.log('Dead-Letter Queue contents:');.** Add this immediately after the preceding part in `retry-jitter-idempotency.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-delivery-guarantees-retries-dlq-0208
console.log('Dead-Letter Queue contents:');
console.table(dlq);
```

**Check this part.** console.log('Dead-Letter Queue contents:'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-delivery-guarantees-retries-dlq-0208" file="retry-jitter-idempotency.mjs" title="Complete retry-jitter-idempotency.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// retry-jitter-idempotency.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node retry-jitter-idempotency.mjs

function deterministicBackoff(attempt, baseMs = 100, capMs = 2000) {
  return Math.min(capMs, baseMs * 2 ** (attempt - 1));
}

function fullJitterBackoff(attempt, baseMs = 100, capMs = 2000) {
  const ceil = deterministicBackoff(attempt, baseMs, capMs);
  return Math.floor(Math.random() * (ceil + 1));
}

function summarizeBuckets(delays, bucketSizeMs = 100) {
  const buckets = new Map();
  for (const d of delays) {
    const b = Math.floor(d / bucketSizeMs) * bucketSizeMs;
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  const peak = Math.max(...buckets.values());
  return { distinctBuckets: buckets.size, maxRetriesInSingle100msWindow: peak };
}

console.log('=== Part 1: Retry Storm Comparison (200 simultaneous failures on attempt 4) ===');
const detDelays = Array.from({ length: 200 }, () => deterministicBackoff(4));
const jitDelays = Array.from({ length: 200 }, () => fullJitterBackoff(4));
console.table([
  { strategy: 'Deterministic Exponential', ...summarizeBuckets(detDelays) },
  { strategy: 'Exponential + Full Jitter', ...summarizeBuckets(jitDelays) },
]);

// --- Part 2: At-Least-Once Worker with Idempotent Ledger & DLQ ---

class TransientError extends Error {
  retryable = true;
}
class PermanentError extends Error {
  retryable = false;
}

const MAX_ATTEMPTS = 3;
const processedJobIds = new Set(); // Simulates UNIQUE(job_id) ledger table
const ledgerEntries = [];          // External side effects applied
const dlq = [];                    // Dead-Letter Queue

const jobs = [
  { id: 'job_ok_with_lost_ack', type: 'lost_ack_once', attempts: 0, failCount: 0 },
  { id: 'job_flaky_s3', type: 'transient_twice', attempts: 0, failCount: 0 },
  { id: 'job_corrupt_pdf', type: 'poison_pill', attempts: 0, failCount: 0 },
  { id: 'job_always_503', type: 'transient_forever', attempts: 0, failCount: 0 },
];

function runWorkerTick(job) {
  job.attempts += 1;

  // Idempotent guard: if already recorded in ledger, ACK immediately with no duplicate side effect
  if (processedJobIds.has(job.id)) {
    return { status: 'ACK_IDEMPOTENT_NOOP', attempt: job.attempts };
  }

  try {
    if (job.type === 'poison_pill') {
      throw new PermanentError('INVALID_PDF_HEADER: missing %PDF- magic bytes');
    }
    if (job.type === 'transient_twice' && job.attempts <= 2) {
      throw new TransientError('S3_503_SLOWDOWN: temporary backend throttle');
    }
    if (job.type === 'transient_forever') {
      throw new TransientError('S3_ETIMEDOUT: socket timed out');
    }

    // Apply side effect + record in idempotency ledger atomically
    processedJobIds.add(job.id);
    ledgerEntries.push({ jobId: job.id, appliedAtAttempt: job.attempts });

    // Simulate worker crashing AFTER side effect committed, BEFORE ACK reached queue
    if (job.type === 'lost_ack_once' && job.attempts === 1) {
      return { status: 'CRASHED_BEFORE_ACK', attempt: job.attempts };
    }

    return { status: 'ACK_DONE', attempt: job.attempts };
  } catch (err) {
    if (!err.retryable || job.attempts >= MAX_ATTEMPTS) {
      dlq.push({
        jobId: job.id,
        attempts: job.attempts,
        retryable: Boolean(err.retryable),
        reason: err.message,
      });
      return { status: 'MOVED_TO_DLQ', attempt: job.attempts, reason: err.message };
    }
    const delayMs = fullJitterBackoff(job.attempts, 50, 500);
    return { status: 'RETRY_SCHEDULED', attempt: job.attempts, delayMs };
  }
}

console.log('\n=== Part 2: At-Least-Once Delivery + Idempotency + DLQ Trace ===');
const queue = [...jobs];
while (queue.length > 0) {
  const job = queue.shift();
  const outcome = runWorkerTick(job);
  console.log(`${job.id.padEnd(22)} ->`, outcome);
  if (outcome.status === 'RETRY_SCHEDULED' || outcome.status === 'CRASHED_BEFORE_ACK') {
    queue.push(job); // Redelivered by broker
  }
}

console.log('\nApplied side effects (must have ZERO duplicates):');
console.table(ledgerEntries);

console.log('Dead-Letter Queue contents:');
console.table(dlq);
```
::::
Run it:

```bash
node retry-jitter-idempotency.mjs
```

Expected output:

```text
=== Part 1: Retry Storm Comparison (200 simultaneous failures on attempt 4) ===
┌─────────┬─────────────────────────────┬─────────────────┬───────────────────────────────┐
│ (index) │ strategy                    │ distinctBuckets │ maxRetriesInSingle100msWindow │
├─────────┼─────────────────────────────┼─────────────────┼───────────────────────────────┤
│ 0       │ 'Deterministic Exponential' │ 1               │ 200                           │
│ 1       │ 'Exponential + Full Jitter' │ 9               │ 31                            │
└─────────┴─────────────────────────────┴─────────────────┴───────────────────────────────┘

=== Part 2: At-Least-Once Delivery + Idempotency + DLQ Trace ===
job_ok_with_lost_ack   -> { status: 'CRASHED_BEFORE_ACK', attempt: 1 }
job_flaky_s3           -> { status: 'RETRY_SCHEDULED', attempt: 1, delayMs: 24 }
job_corrupt_pdf        -> { status: 'MOVED_TO_DLQ', attempt: 1, reason: 'INVALID_PDF_HEADER: missing %PDF- magic bytes' }
job_always_503         -> { status: 'RETRY_SCHEDULED', attempt: 1, delayMs: 41 }
job_ok_with_lost_ack   -> { status: 'ACK_IDEMPOTENT_NOOP', attempt: 2 }
job_flaky_s3           -> { status: 'RETRY_SCHEDULED', attempt: 2, delayMs: 73 }
job_always_503         -> { status: 'RETRY_SCHEDULED', attempt: 2, delayMs: 12 }
job_flaky_s3           -> { status: 'ACK_DONE', attempt: 3 }
job_always_503         -> { status: 'MOVED_TO_DLQ', attempt: 3, reason: 'S3_ETIMEDOUT: socket timed out' }

Applied side effects (must have ZERO duplicates):
┌─────────┬────────────────────────┬──────────────────┐
│ (index) │ jobId                  │ appliedAtAttempt │
├─────────┼────────────────────────┼──────────────────┤
│ 0       │ 'job_ok_with_lost_ack' │ 1                │
│ 1       │ 'job_flaky_s3'         │ 3                │
└─────────┴────────────────────────┴──────────────────┘
Dead-Letter Queue contents:
┌─────────┬───────────────────┬──────────┬───────────┬────────────────────────────────────────────────┐
│ (index) │ jobId             │ attempts │ retryable │ reason                                         │
├─────────┼───────────────────┼──────────┼───────────┼────────────────────────────────────────────────┤
│ 0       │ 'job_corrupt_pdf' │ 1        │ false     │ 'INVALID_PDF_HEADER: missing %PDF- magic bytes'│
│ 1       │ 'job_always_503'  │ 3        │ true      │ 'S3_ETIMEDOUT: socket timed out'               │
└─────────┴───────────────────┴──────────┴───────────┴────────────────────────────────────────────────┘
```

Observe every property verified by the trace:

- **Zero retry storm**: Full Jitter cut peak concurrency in a 100 ms window from **200** down to ~**25–35**.
- **Effectively-once execution**: `job_ok_with_lost_ack` was delivered twice, yet applied its side effect strictly once.
- **Fast poison quarantine**: `job_corrupt_pdf` went directly to the DLQ on attempt 1 without wasting attempts 2 and 3.
- **Bounded transient retries**: `job_flaky_s3` recovered on attempt 3, while `job_always_503` stopped after attempt 3 and landed cleanly in the DLQ.

---

## Common Mistakes and Production Failure Scenarios

1. **Treating `maxAttempts` as a Retry Count Without Tracking Persisted Attempts**: Keeping the retry counter only in worker RAM resets the counter to `0` every time the worker process restarts, turning a crash-inducing poison pill into an infinite loop. Always persist `attempts` in the queue/database *before* executing the job.
2. **Swallowing Errors in `try/catch` and Returning Success**: Catching an exception, logging it, and letting the handler return normally causes the broker to **ACK** a failed job—silently losing the work forever.
3. **Forgetting to Cap Exponential Backoff**: `2 ** 30` seconds is 34 years. Always wrap backoff calculations in `Math.min(capMs, ...)`.
4. **Never Monitoring or Replaying the DLQ**: A DLQ without alerts and a replay procedure is just a fancy trash can. Attach a metric (`dlq_jobs_total`) and write an operational runbook for inspecting and re-queuing dead-lettered documents.

---

## Exercises and Knowledge Checks

1. **Failure Trace**: Suppose a worker receives a job to send a password-reset email via an external HTTP API (which does not support idempotency keys). Explain why neither at-most-once nor at-least-once can guarantee the user receives *strictly* one email, and decide which guarantee you would choose for password resets vs. bank wire transfers.
2. **Error Classification Audit**: For DocuFlow's ingestion worker, classify each error as **transient** or **permanent**: (a) S3 returns `503 SlowDown`, (b) PostgreSQL throws `ECONNREFUSED`, (c) `TextDecoder('utf-8', { fatal: true })` throws `TypeError`, (d) PDF contains an encryption dictionary requiring a user password, (e) S3 object exceeds the 10 MB memory guard.
3. **Equal Jitter Experiment**: Extend `retry-jitter-idempotency.mjs` with an `equalJitterBackoff` function and compare its minimum delay, average delay, and peak 100 ms bucket concurrency against Full Jitter.

---

## References and Further Reading

- [AWS Architecture Blog: Exponential Backoff and Jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)
- [MIT 6.5840: Distributed Systems](https://pdos.csail.mit.edu/6.824/)
- [Google SRE Book: Handling Overload](https://sre.google/books/)
- [Stripe Engineering: Designing Robust and Predictable APIs with Idempotency](https://stripe.com/blog/idempotency)
