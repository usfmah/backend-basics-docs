## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed:

- [Fault Tolerance, Error Classification, Timeouts, and Retry Storms](/lesson/fault-tolerance-timeouts-retries) (error classification, timeouts, and retry budgets)
- [Circuit Breakers, Bulkheads, Load Shedding, and Graceful Degradation](/lesson/circuit-breakers-graceful-degradation) (circuit breakers and fail-open fallbacks)
- [Liveness and Readiness Probes, Graceful Shutdown, SLIs, and SLOs](/lesson/health-checks-shutdown-slos) (readiness probes and ordered shutdown draining)
- [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers) (injecting test doubles and wrappers)

By the end of this lesson, you will be able to:

1. Explain why untested error-handling paths are the single most common source of prolonged production outages.
2. Apply **chaos engineering principles** pragmatically for small backend teams without needing enterprise-scale chaos platforms.
3. Build **deterministic fault-injection wrappers** that simulate timeouts, connection drops (`ECONNRESET`/`ECONNREFUSED`), mid-transaction failures, duplicate deliveries, and clock skew in milliseconds inside CI.
4. Prove retry idempotency, fail-open cache degradation, and graceful shutdown draining automatically using Node.js's built-in `node:test` runner.

## The Motivating Problem: The Fallacy of Happy-Path Testing

Almost every backend repository has dozens of tests verifying the happy path: *"POST a valid document -> expect 201 -> GET the document -> expect 200."* Yet when production breaks at 3:00 AM, it rarely breaks on the happy path. It breaks inside the `catch` block nobody ever ran:

- A timeout fallback calls `res.json(...)` after Express already timed out and sent headers, crashing the process with `ERR_HTTP_HEADERS_SENT`.
- A retry loop forgets to reset the database client after a `ROLLBACK`, leaking a broken transaction back into the pool.
- A fail-open Redis catch block accidentally catches a real `TypeError` bug and silently returns stale empty counts forever.
- A `SIGTERM` handler closes PostgreSQL before the worker finishes its active job tick, causing `Cannot use a pool after calling end on the pool` on every deployment.

**Rule of reliability engineering:** *Any fault-tolerance code that has never been executed by an automated test does not exist.* Waiting for a real AWS outage or PostgreSQL crash to discover whether your `catch` block works is unacceptable engineering.

## Chaos Engineering Principles for Small Teams

You may have heard of Netflix's "Chaos Monkey" randomly terminating production servers. Small teams do **not** start by randomly killing production VMs—that is reckless unless your observability and automation are already mature. Instead, apply the **four scientific principles of chaos engineering** starting in local CI and staging:

1. **Define steady state**: State a measurable invariant before injecting any fault (e.g., *"When Redis refuses connections, `GET /counts` still returns `200 OK` within 200 ms with `source: 'database'` and exact row counts"*).
2. **Formulate a falsifiable hypothesis**: Predict what will happen under a specific fault (*"If S3 drops the connection on attempt 1 and succeeds on attempt 2, the ingestion worker marks the document `INDEXED` without creating duplicate search rows or leaking memory"*).
3. **Inject controlled, deterministic faults**: Replace randomness with reproducible scripts so a failing test fails **100% of the time** on any developer laptop and in GitHub Actions.
4. **Minimize blast radius and automate the regression test**: Every real production incident should yield a deterministic fault-injection test in CI so that exact failure mode can never silently regress.

```mermaid
flowchart LR
    HYP["1. Define Steady State & Hypothesis"] --> INJ["2. Inject Deterministic Fault (Timeout / Drop / Mid-Tx / Skew)"]
    INJ --> OBS["3. Observe Outputs, Logs, Metrics & DB State"]
    OBS --> VER{"Invariant Held?"}
    VER -->|"No"| FIX["4. Fix Fault Handling Code"]
    FIX --> INJ
    VER -->|"Yes"| CI["5. Lock In As Automated CI Regression Test"]
```

## Five Essential Deterministic Fault-Injection Techniques

Because DocuFlow uses clean **Dependency Injection** (taught in [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers)), you do not need root kernel privileges or `iptables` to reproduce 90% of distributed failure modes. Wrap your dependency interfaces (PostgreSQL repository, Redis client, S3 client, HTTP `fetch`, and system clock) with a deterministic fault injector.

### 1. Simulated Latency and Timeouts

Never use `sleep(15000)` in unit tests—nobody wants a 10-minute CI pipeline. Instead:
- Make timeouts configurable via constructor/config injection (e.g., `timeoutMs = 50` in tests, `5000` in production).
- Inject a fault wrapper that awaits `delay(latencyMs, undefined, { signal })` and verify that the caller actually passes an `AbortSignal` and aborts cleanly with `TimeoutError` within ~50 ms (not hanging forever).

### 2. Connection Drops and Partial Failures (`ECONNREFUSED`, `ECONNRESET`, `503`)

Create a **scripted sequence fault injector** (for example: `[fail('ECONNRESET'), fail('503'), succeed()]`). This deterministically tests:
- Does attempt 1 fail and trigger a retry?
- Does attempt 2 fail and trigger backoff?
- Does attempt 3 succeed and leave zero duplicate side effects?
- What if all attempts fail—does the error propagate cleanly without crashing the Node.js process?

### 3. Mid-Transaction Errors and Rollback Verification

Many bugs hide between statement #1 and statement #2 inside a SQL transaction (for example: inserting a document row succeeds, then updating workspace `used_bytes` throws an error). Inject a fault specifically on the **second query** inside the transaction and assert:
1. `ROLLBACK` was executed (not `COMMIT`).
2. The partial first write is invisible after the failure.
3. The database client was released back to the pool (`client.release()`).

### 4. Duplicate Deliveries and Retry Idempotency

In distributed systems, networks routinely deliver the same HTTP request or background job **twice** (because the first response was lost before reaching the caller). In CI, explicitly execute the exact same operation twice—both sequentially and concurrently with `Promise.all([op(), op()])`—and assert:
- Only one row or side effect exists in storage.
- The returned ID / state matches consistently without duplicating quotas or outbox events.

### 5. Clock Skew and Expiration Boundaries

Never call `Date.now()` directly inside lease-expiry, session-expiry, or circuit-breaker cooldown logic without allowing an injectable `clock: () => number` (defaulting to `Date.now`). With a **controllable fake clock**:
- Test a 30-second job lease expiring in `0.2 ms` of real test time by calling `clock.advance(31_000)`.
- Test **backward clock jumps** (NTP stepping the clock backward by 5 seconds) to confirm your monotonic timers (`performance.now()`) and cooldown calculations do not freeze or return negative timeouts!

## Testing Faults at Three Levels in CI

| Test Layer | Speed | What Faults to Inject | Example DocuFlow Test |
| :--- | :--- | :--- | :--- |
| **In-Process Fault-Injection Tests** (`node:test` / Vitest) | `< 100 ms` | Scripted failures, timeouts, mid-tx exceptions, fake clocks, shutdown ordering | Circuit breaker transitions, retry idempotency, worker drain on shutdown |
| **Integration Fault Tests** (Real Postgres + Real HTTP via Supertest) | `1–3 s` | Real SQL constraint races (`23505`), real `statement_timeout` (`SELECT pg_sleep(1)`), unreachable Redis port (`127.0.0.1:1`) | `/health/ready` returns `503` when DB query times out; `/counts` falls back to Postgres when Redis is down |
| **Container / Proxy Fault Tests** (Docker Compose / Toxiproxy) | `5–30 s` | TCP blackholes, bandwidth throttling, real `SIGTERM` signal to `node dist/main.js` | Send `kill -TERM <pid>` during live requests and assert 0 dropped responses and exit code `0` |

## Runnable Lab: Deterministic Fault-Injection Test Suite with `node:test`

Let's write a complete, runnable reliability test suite using Node.js 24's built-in test runner (`node:test` and `node:assert/strict`) with zero external packages. It implements a small `DocumentIntakeService` + `FaultInjector` and proves five concrete reliability properties:

1. **Transient failure recovery + retry idempotency**: S3 fails twice with `ECONNRESET` and succeeds on attempt 3 without creating duplicate metadata rows.
2. **Permanent failure fast-fail**: A `400 InvalidPdfError` aborts immediately on attempt 1 (zero wasted retries).
3. **Timeout enforcement with `AbortSignal`**: A blackholed S3 call aborts cleanly within the configured timeout budget.
4. **Mid-transaction rollback**: A database failure during quota update rolls back the document insert so no orphaned row remains.
5. **Graceful shutdown draining**: Calling `shutdown()` while a request is in flight waits for the active write to complete before closing the DB pool, while rejecting new incoming work immediately.

Save as `reliability-suite.test.mjs` (uses **Node.js 24 built-ins only**):

**Build `reliability-suite.test.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 10 · reliability-suite.test.mjs.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
// reliability-suite.test.mjs
// Run with: node --test reliability-suite.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// --- Reusable Deterministic Fault Injector ---
class FaultInjector {
  constructor(script = []) {
    this.script = [...script];
    this.calls = 0;
  }

  async run(fn, signal) {
    this.calls++;
    const step = this.script.shift();
    if (!step) return fn(signal);

```

**Check this part.** reliability-suite.test.mjs Run with: node --test reliability-suite.test.mjs Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-failure-reproduction-reliability-testing-0104-practice-1" type="testing-challenge" title="Verify the failure boundary in reliability-suite.test.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `reliability-suite.test.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 10 · if (step.type === 'delay') {.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
    if (step.type === 'delay') {
      await delay(step.ms, undefined, { signal });
      return fn(signal);
    }
    if (step.type === 'error') {
      const err = new Error(step.message);
      err.code = step.code;
      err.retryable = step.retryable ?? false;
      throw err;
    }
    return fn(signal);
  }
}

// --- Fake Transactional Store with Rollback Support ---
class FakeDb {
  constructor() {
    this.documents = new Map();
    this.quotaUsed = 0;
    this.closed = false;
    this.failQuotaUpdate = false;
  }

```

**Check this part.** if (step.type === 'delay') { await delay(step.ms, undefined, { signal }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 10 · async transaction(work) {.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
  async transaction(work) {
    if (this.closed) throw new Error('Database pool is closed');
    const snapshotDocs = new Map(this.documents);
    const snapshotQuota = this.quotaUsed;
    try {
      return await work({
        insertDoc: async (id, record) => {
          this.documents.set(id, record);
        },
        addQuota: async (bytes) => {
          if (this.failQuotaUpdate) {
            throw new Error('Simulated mid-transaction disk I/O failure');
          }
          this.quotaUsed += bytes;
        },
      });
    } catch (err) {
      // Deterministic rollback
      this.documents = snapshotDocs;
      this.quotaUsed = snapshotQuota;
      throw err;
    }
  }

  async close() {
    this.closed = true;
  }
}

```

**Check this part.** async transaction(work) { if (this.closed) throw new Error('Database pool is closed'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 10 · - System Under Test: Resilient Document Intake Service ---.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
// --- System Under Test: Resilient Document Intake Service ---
class DocumentIntakeService {
  constructor({ db, storageFault, attemptTimeoutMs = 60, maxRetries = 2 }) {
    this.db = db;
    this.storageFault = storageFault;
    this.attemptTimeoutMs = attemptTimeoutMs;
    this.maxRetries = maxRetries;
    this.idempotencyCache = new Map();
    this.shuttingDown = false;
    this.inFlight = new Set();
  }

  async upload({ idempotencyKey, docId, bytes, workDelayMs = 0 }) {
    if (this.shuttingDown) {
      const err = new Error('Service is shutting down');
      err.status = 503;
      throw err;
    }
    if (this.idempotencyCache.has(idempotencyKey)) {
      return this.idempotencyCache.get(idempotencyKey);
    }

```

**Check this part.** - System Under Test: Resilient Document Intake Service --- class DocumentIntakeService { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 10 · const promise = this.#executeUpload({ idempotencyKey, docId, bytes, workDelayMs });.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
    const promise = this.#executeUpload({ idempotencyKey, docId, bytes, workDelayMs });
    this.inFlight.add(promise);
    try {
      const result = await promise;
      this.idempotencyCache.set(idempotencyKey, result);
      return result;
    } finally {
      this.inFlight.delete(promise);
    }
  }

  async #executeUpload({ docId, bytes, workDelayMs }) {
    // Step 1: Upload bytes to object storage with bounded timeout + retry on transient errors
    let uploaded = false;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const signal = AbortSignal.timeout(this.attemptTimeoutMs);
      try {
        await this.storageFault.run(async (sig) => {
          if (workDelayMs > 0) await delay(workDelayMs, undefined, { signal: sig });
          return { key: `acme/${docId}` };
        }, signal);
        uploaded = true;
        break;
      } catch (err) {
        const isRetryable =
          err?.retryable === true ||
          err?.name === 'TimeoutError' ||
          err?.cause?.name === 'TimeoutError';
        if (!isRetryable || attempt === this.maxRetries) throw err;
        await delay(5 * (attempt + 1)); // short deterministic backoff for tests
      }
```

**Check this part.** const promise = this.#executeUpload({ idempotencyKey, docId, bytes, workDelayMs }); this.inFlight.add(promise); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 10 · assert.equal(uploaded, true);.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
    }

    assert.equal(uploaded, true);

    // Step 2: Persist metadata + quota atomically
    await this.db.transaction(async (tx) => {
      await tx.insertDoc(docId, { docId, bytes, status: 'QUEUED' });
      await tx.addQuota(bytes);
    });

    return { docId, status: 'QUEUED', bytes };
  }

  async shutdown() {
    this.shuttingDown = true;
    await Promise.allSettled([...this.inFlight]);
    await this.db.close();
  }
}

// --- Automated Reliability Test Suite ---

test('recovers from transient ECONNRESET failures and keeps retries idempotent', async () => {
  const db = new FakeDb();
  const storageFault = new FaultInjector([
    { type: 'error', code: 'ECONNRESET', message: 'socket hang up', retryable: true },
    { type: 'error', code: '503', message: 'SlowDown', retryable: true },
  ]);
  const service = new DocumentIntakeService({ db, storageFault, maxRetries: 2 });

```

**Check this part.** assert.equal(uploaded, true); Step 2: Persist metadata + quota atomically Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-failure-reproduction-reliability-testing-0104-practice-2" type="testing-challenge" title="Verify the failure boundary in reliability-suite.test.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `reliability-suite.test.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 7 of 10 · const first = await service.upload({ idempotencyKey: 'key-1', docId: 'doc-1', bytes: 1024 });.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
  const first = await service.upload({ idempotencyKey: 'key-1', docId: 'doc-1', bytes: 1024 });
  const duplicate = await service.upload({ idempotencyKey: 'key-1', docId: 'doc-1', bytes: 1024 });

  assert.deepEqual(first, { docId: 'doc-1', status: 'QUEUED', bytes: 1024 });
  assert.deepEqual(duplicate, first);
  assert.equal(storageFault.calls, 3, 'Should succeed on 3rd attempt and skip S3 on idempotent replay');
  assert.equal(db.documents.size, 1);
  assert.equal(db.quotaUsed, 1024);
});

test('fails fast on permanent validation error without retrying', async () => {
  const db = new FakeDb();
  const storageFault = new FaultInjector([
    { type: 'error', code: 'INVALID_PDF', message: 'Malformed header', retryable: false },
  ]);
  const service = new DocumentIntakeService({ db, storageFault, maxRetries: 3 });

  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-2', docId: 'doc-2', bytes: 512 }),
    /Malformed header/,
  );
  assert.equal(storageFault.calls, 1, 'Permanent errors must never be retried');
  assert.equal(db.documents.size, 0);
});

```

**Check this part.** const first = await service.upload({ idempotencyKey: 'key-1', docId: 'doc-1', bytes: 1024 }); const duplicate = await service.upload({ idempotencyKey: 'key-1', docId: 'doc-1', bytes: 1024 }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 10 · test('aborts hung storage call within bounded attemptTimeoutMs', async () => {.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
test('aborts hung storage call within bounded attemptTimeoutMs', async () => {
  const db = new FakeDb();
  const storageFault = new FaultInjector([
    { type: 'delay', ms: 5000 }, // Blackholed socket
  ]);
  const service = new DocumentIntakeService({
    db,
    storageFault,
    attemptTimeoutMs: 40,
    maxRetries: 0,
  });

  const start = performance.now();
  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-3', docId: 'doc-3', bytes: 256 }),
    (err) => err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError',
  );
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `Expected fast abort near 40ms, got ${elapsed.toFixed(1)}ms`);
});

test('rolls back document insert when quota update fails mid-transaction', async () => {
  const db = new FakeDb();
  db.failQuotaUpdate = true;
  const service = new DocumentIntakeService({ db, storageFault: new FaultInjector() });

```

**Check this part.** test('aborts hung storage call within bounded attemptTimeoutMs', async () => { const storageFault = new FaultInjector([ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 10 · await assert.rejects(.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-4', docId: 'doc-4', bytes: 4096 }),
    /mid-transaction/,
  );
  assert.equal(db.documents.size, 0, 'Rolled-back document must not remain in DB');
  assert.equal(db.quotaUsed, 0, 'Quota must remain unchanged');
});

test('drains in-flight upload on shutdown while rejecting new work with 503', async () => {
  const db = new FakeDb();
  const service = new DocumentIntakeService({
    db,
    storageFault: new FaultInjector(),
    attemptTimeoutMs: 300,
  });

  const inFlight = service.upload({
    idempotencyKey: 'key-5',
    docId: 'doc-5',
    bytes: 2048,
    workDelayMs: 60,
  });

  await delay(15);
  const shutdownPromise = service.shutdown();

```

**Check this part.** () => service.upload({ idempotencyKey: 'key-4', docId: 'doc-4', bytes: 4096 }), assert.equal(db.documents.size, 0, 'Rolled-back document must not remain in DB'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 10 of 10 · New upload during shutdown must fail fast with 503.** Add this immediately after the preceding part in `reliability-suite.test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-failure-reproduction-reliability-testing-0104
  // New upload during shutdown must fail fast with 503
  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-6', docId: 'doc-6', bytes: 100 }),
    (err) => err.status === 503,
  );

  // In-flight upload must still complete cleanly before DB closes
  const completed = await inFlight;
  await shutdownPromise;

  assert.equal(completed.status, 'QUEUED');
  assert.equal(db.documents.has('doc-5'), true);
  assert.equal(db.closed, true);
});
```

**Check this part.** New upload during shutdown must fail fast with 503 () => service.upload({ idempotencyKey: 'key-6', docId: 'doc-6', bytes: 100 }), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-failure-reproduction-reliability-testing-0104" file="reliability-suite.test.mjs" title="Complete reliability-suite.test.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// reliability-suite.test.mjs
// Run with: node --test reliability-suite.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// --- Reusable Deterministic Fault Injector ---
class FaultInjector {
  constructor(script = []) {
    this.script = [...script];
    this.calls = 0;
  }

  async run(fn, signal) {
    this.calls++;
    const step = this.script.shift();
    if (!step) return fn(signal);

    if (step.type === 'delay') {
      await delay(step.ms, undefined, { signal });
      return fn(signal);
    }
    if (step.type === 'error') {
      const err = new Error(step.message);
      err.code = step.code;
      err.retryable = step.retryable ?? false;
      throw err;
    }
    return fn(signal);
  }
}

// --- Fake Transactional Store with Rollback Support ---
class FakeDb {
  constructor() {
    this.documents = new Map();
    this.quotaUsed = 0;
    this.closed = false;
    this.failQuotaUpdate = false;
  }

  async transaction(work) {
    if (this.closed) throw new Error('Database pool is closed');
    const snapshotDocs = new Map(this.documents);
    const snapshotQuota = this.quotaUsed;
    try {
      return await work({
        insertDoc: async (id, record) => {
          this.documents.set(id, record);
        },
        addQuota: async (bytes) => {
          if (this.failQuotaUpdate) {
            throw new Error('Simulated mid-transaction disk I/O failure');
          }
          this.quotaUsed += bytes;
        },
      });
    } catch (err) {
      // Deterministic rollback
      this.documents = snapshotDocs;
      this.quotaUsed = snapshotQuota;
      throw err;
    }
  }

  async close() {
    this.closed = true;
  }
}

// --- System Under Test: Resilient Document Intake Service ---
class DocumentIntakeService {
  constructor({ db, storageFault, attemptTimeoutMs = 60, maxRetries = 2 }) {
    this.db = db;
    this.storageFault = storageFault;
    this.attemptTimeoutMs = attemptTimeoutMs;
    this.maxRetries = maxRetries;
    this.idempotencyCache = new Map();
    this.shuttingDown = false;
    this.inFlight = new Set();
  }

  async upload({ idempotencyKey, docId, bytes, workDelayMs = 0 }) {
    if (this.shuttingDown) {
      const err = new Error('Service is shutting down');
      err.status = 503;
      throw err;
    }
    if (this.idempotencyCache.has(idempotencyKey)) {
      return this.idempotencyCache.get(idempotencyKey);
    }

    const promise = this.#executeUpload({ idempotencyKey, docId, bytes, workDelayMs });
    this.inFlight.add(promise);
    try {
      const result = await promise;
      this.idempotencyCache.set(idempotencyKey, result);
      return result;
    } finally {
      this.inFlight.delete(promise);
    }
  }

  async #executeUpload({ docId, bytes, workDelayMs }) {
    // Step 1: Upload bytes to object storage with bounded timeout + retry on transient errors
    let uploaded = false;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const signal = AbortSignal.timeout(this.attemptTimeoutMs);
      try {
        await this.storageFault.run(async (sig) => {
          if (workDelayMs > 0) await delay(workDelayMs, undefined, { signal: sig });
          return { key: `acme/${docId}` };
        }, signal);
        uploaded = true;
        break;
      } catch (err) {
        const isRetryable =
          err?.retryable === true ||
          err?.name === 'TimeoutError' ||
          err?.cause?.name === 'TimeoutError';
        if (!isRetryable || attempt === this.maxRetries) throw err;
        await delay(5 * (attempt + 1)); // short deterministic backoff for tests
      }
    }

    assert.equal(uploaded, true);

    // Step 2: Persist metadata + quota atomically
    await this.db.transaction(async (tx) => {
      await tx.insertDoc(docId, { docId, bytes, status: 'QUEUED' });
      await tx.addQuota(bytes);
    });

    return { docId, status: 'QUEUED', bytes };
  }

  async shutdown() {
    this.shuttingDown = true;
    await Promise.allSettled([...this.inFlight]);
    await this.db.close();
  }
}

// --- Automated Reliability Test Suite ---

test('recovers from transient ECONNRESET failures and keeps retries idempotent', async () => {
  const db = new FakeDb();
  const storageFault = new FaultInjector([
    { type: 'error', code: 'ECONNRESET', message: 'socket hang up', retryable: true },
    { type: 'error', code: '503', message: 'SlowDown', retryable: true },
  ]);
  const service = new DocumentIntakeService({ db, storageFault, maxRetries: 2 });

  const first = await service.upload({ idempotencyKey: 'key-1', docId: 'doc-1', bytes: 1024 });
  const duplicate = await service.upload({ idempotencyKey: 'key-1', docId: 'doc-1', bytes: 1024 });

  assert.deepEqual(first, { docId: 'doc-1', status: 'QUEUED', bytes: 1024 });
  assert.deepEqual(duplicate, first);
  assert.equal(storageFault.calls, 3, 'Should succeed on 3rd attempt and skip S3 on idempotent replay');
  assert.equal(db.documents.size, 1);
  assert.equal(db.quotaUsed, 1024);
});

test('fails fast on permanent validation error without retrying', async () => {
  const db = new FakeDb();
  const storageFault = new FaultInjector([
    { type: 'error', code: 'INVALID_PDF', message: 'Malformed header', retryable: false },
  ]);
  const service = new DocumentIntakeService({ db, storageFault, maxRetries: 3 });

  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-2', docId: 'doc-2', bytes: 512 }),
    /Malformed header/,
  );
  assert.equal(storageFault.calls, 1, 'Permanent errors must never be retried');
  assert.equal(db.documents.size, 0);
});

test('aborts hung storage call within bounded attemptTimeoutMs', async () => {
  const db = new FakeDb();
  const storageFault = new FaultInjector([
    { type: 'delay', ms: 5000 }, // Blackholed socket
  ]);
  const service = new DocumentIntakeService({
    db,
    storageFault,
    attemptTimeoutMs: 40,
    maxRetries: 0,
  });

  const start = performance.now();
  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-3', docId: 'doc-3', bytes: 256 }),
    (err) => err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError',
  );
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `Expected fast abort near 40ms, got ${elapsed.toFixed(1)}ms`);
});

test('rolls back document insert when quota update fails mid-transaction', async () => {
  const db = new FakeDb();
  db.failQuotaUpdate = true;
  const service = new DocumentIntakeService({ db, storageFault: new FaultInjector() });

  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-4', docId: 'doc-4', bytes: 4096 }),
    /mid-transaction/,
  );
  assert.equal(db.documents.size, 0, 'Rolled-back document must not remain in DB');
  assert.equal(db.quotaUsed, 0, 'Quota must remain unchanged');
});

test('drains in-flight upload on shutdown while rejecting new work with 503', async () => {
  const db = new FakeDb();
  const service = new DocumentIntakeService({
    db,
    storageFault: new FaultInjector(),
    attemptTimeoutMs: 300,
  });

  const inFlight = service.upload({
    idempotencyKey: 'key-5',
    docId: 'doc-5',
    bytes: 2048,
    workDelayMs: 60,
  });

  await delay(15);
  const shutdownPromise = service.shutdown();

  // New upload during shutdown must fail fast with 503
  await assert.rejects(
    () => service.upload({ idempotencyKey: 'key-6', docId: 'doc-6', bytes: 100 }),
    (err) => err.status === 503,
  );

  // In-flight upload must still complete cleanly before DB closes
  const completed = await inFlight;
  await shutdownPromise;

  assert.equal(completed.status, 'QUEUED');
  assert.equal(db.documents.has('doc-5'), true);
  assert.equal(db.closed, true);
});
```
::::
Run the suite:

```bash
node --test reliability-suite.test.mjs
```

Expected output:

```text
✔ recovers from transient ECONNRESET failures and keeps retries idempotent (...)
✔ fails fast on permanent validation error without retrying (...)
✔ aborts hung storage call within bounded attemptTimeoutMs (...)
✔ rolls back document insert when quota update fails mid-transaction (...)
✔ drains in-flight upload on shutdown while rejecting new work with 503 (...)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
```

All five distributed failure modes ran deterministically in under 150 milliseconds with zero flakiness.

## Common Mistakes and Production Failure Scenarios

1. **Using `Math.random()` in CI fault tests**: Random chaos in CI causes flaky builds that developers start ignoring or disabling. Always seed or script deterministic failure sequences in automated test suites.
2. **Mocking so deeply that real driver behavior is hidden**: Mocking `pg.Pool.query` proves your JavaScript `catch` block works, but it does **not** prove you spelled `statement_timeout` correctly in `new Pool({ statement_timeout: 5000 })`. Always pair fast in-process fault tests with at least one integration test against real PostgreSQL (for example, running `SELECT pg_sleep(1)` against a pool configured with `statement_timeout: 100`).
3. **Leaving background timers or open sockets dangling after fault tests**: If a failed test leaks a `setInterval` or open `Pool`, Vitest or `node --test` hangs at the end of the suite. Always clean up resources inside `afterEach` / `afterAll` hooks.
4. **Testing only sequential duplicates instead of concurrent races**: Sequential retries catch idempotency-key bugs, whereas `Promise.all([req(), req()])` catches TOCTOU (time-of-check to time-of-use) race conditions in PostgreSQL unique constraints and quota updates.

## Exercises and Knowledge Checks

1. **Add a concurrent duplicate race test**: Extend `reliability-suite.test.mjs` so two identical calls with the same `idempotencyKey` are launched simultaneously via `Promise.all(...)` while `workDelayMs: 50`. Does the current `idempotencyCache` prevent duplicate uploads when both arrive before the first finishes? Fix it by storing the in-flight `Promise` (request coalescing) or deduplicating at the storage layer!
2. **Add a clock-skew test**: Build a small `LeaseChecker` that uses an injected `clock: () => number` and write a `node:test` case proving a 30-second job lease expires after advancing the fake clock by 30,001 ms, and does not crash if the wall clock steps backward by 5,000 ms.
3. **Design a real-PostgreSQL timeout test**: Write down the exact SQL query and `pg.Pool` option you would use in a Vitest integration test to verify that DocuFlow's database timeout aborts runaway queries with PostgreSQL SQLSTATE `57014` (`query_canceled`).

## References and Further Reading

- [Principles of Chaos Engineering](https://principlesofchaos.org/)
- [Google SRE Book: Testing for Reliability](https://sre.google/sre-book/testing-for-reliability/)
- [Node.js Documentation: Built-in Test Runner (`node:test`)](https://nodejs.org/api/test.html)
- [Shopify Toxiproxy (TCP Fault-Injection Proxy for Integration Tests)](https://github.com/Shopify/toxiproxy)
