## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed:

- [Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp) (socket states, TCP retransmissions, and connection teardown)
- [Asynchronous I/O, Promises, and Error Propagation](/lesson/async-io-promises-errors) (`Promise` rejection semantics and `AbortSignal`)
- [Delivery Guarantees, Acknowledgments, Backoff, Idempotency, and DLQs](/lesson/delivery-guarantees-retries-dlq) (idempotency and background retry mechanics)
- [Connection Pooling, Schema Migrations, and Advisory Locks](/lesson/connection-pooling-migrations) (bounded database connection pools)

By the end of this lesson, you will be able to:

1. Explain why partial failure is the normal operating mode of networked backend systems rather than an exceptional edge case.
2. Classify backend failures into transient, permanent, and ambiguous categories so retries never corrupt state or waste capacity.
3. Design layered timeout budgets across clients, reverse proxies, API handlers, PostgreSQL pools, Redis, and object storage.
4. Calculate retry amplification across multi-tier call chains and explain why unjittered retries trigger self-inflicted denial-of-service storms.
5. Implement `AbortSignal.timeout()`, exponential backoff with full jitter, and token-based retry budgets in Node.js 24.

## The Motivating Problem: Why a Slow Dependency Kills Everything

Imagine DocuFlow running on a Tuesday afternoon with 500 concurrent users. PostgreSQL is healthy, CPU utilization on your Node.js API servers is 18%, and average response time is 25 ms. Suddenly, an upstream S3 storage node experiences packet loss. Connections to S3 do not fail immediately with `ECONNREFUSED`; instead, TCP packets vanish into a black hole and sockets sit open waiting for the operating system's default TCP timeout—often 120 seconds or longer.

Look at what happens inside a naive backend with no explicit timeouts and aggressive retries:

1. Upload and download endpoints wait indefinitely for S3 responses. Each pending request holds an Express socket, memory buffers, and—if you acquired a database connection before calling S3—a PostgreSQL pool slot.
2. Within 4 seconds, all 10 slots in the PostgreSQL connection pool are occupied by stalled requests waiting on S3.
3. Now even endpoints that never touch S3—login, workspace listing, and full-text search—cannot check out a database connection. They queue up and time out.
4. Browser clients and SDKs see 504 Gateway Timeout errors after 30 seconds and automatically retry every 1 second in lockstep. Inbound traffic triples precisely while the backend has zero spare capacity.
5. When S3 finally recovers two minutes later, the queued retry tsunami immediately saturates the database and Node.js event loop again. The outage persists long after the original hardware fault is gone.

This chain reaction is called a **cascading failure**. A single slow dependency turned a minor, localized hiccup into a full platform outage. Fault-tolerant backend engineering starts with one core realization: **a slow dependency is far more dangerous than a fast-failing one**.

## Partial Failure: The Fundamental Difference Between Local and Distributed Code

When you write single-process code, failure is usually binary and immediate: either the CPU executes your function or the entire process crashes. In a networked backend, **partial failure** is the norm:

- The network can drop your request packet before it reaches PostgreSQL or S3.
- The dependency can receive the request, commit the write to disk, and crash right before sending the HTTP `200 OK` or PostgreSQL `CommandComplete` packet.
- The dependency can stay alive but become 50x slower because of garbage collection pauses, disk I/O contention, lock waits, or noisy neighbors.

From the caller's perspective, a request dropped before arrival and a request dropped after committing look **identical**: both end in a timeout or socket reset (`ECONNRESET`). This asymmetry—called **ambiguous outcome**—governs every timeout and retry rule you will ever write.

## Classifying Errors Before Retrying

Retrying blindly is one of the fastest ways to corrupt customer data or melt a struggling database. Every failure must be classified into one of three categories before deciding whether to retry:

| Failure Class | Concrete Examples | Safe to Retry? | Engineering Action |
| :--- | :--- | :--- | :--- |
| **Permanent (Client / Domain Error)** | HTTP `400`, `401`, `403`, `404`, `409`, `422`; PostgreSQL `23505` (unique violation), `23514` (check violation); malformed PDF bytes | **Never** | Return immediately to the caller. Retrying 10 times produces the exact same error 10 times while burning CPU and DB slots. |
| **Transient (Pre-Commit / Clearly Safe)** | `ECONNREFUSED`, DNS `EAI_AGAIN`, HTTP `429 Too Many Requests`, HTTP `503 Service Unavailable`, PostgreSQL `40001` (serialization failure), `40P01` (deadlock detected) | **Yes**, with jittered backoff and retry budget | The operation either never reached the server or the database cleanly aborted the transaction. |
| **Ambiguous (In-Flight Timeout / Reset)** | `AbortError` (timeout), `ETIMEDOUT`, `ECONNRESET`, `EPIPE`, HTTP `502`/`504` | **Only if the operation is idempotent** | Safe for `GET`, `HEAD`, `PUT` by content hash, or `POST` protected by an `Idempotency-Key` (covered in [Idempotency Keys, Conditional Requests, ETags, and API Contracts](/lesson/idempotency-etags-contracts)). Never auto-retry non-idempotent mutations. |

Notice the trap with HTTP `500 Internal Server Error`: a `500` caused by a `TypeError: Cannot read properties of undefined` is a deterministic software bug, not a transient blip. Retrying it blindly only turns one bug into four identical crashes. Treat `503` and `429` (especially when accompanied by a `Retry-After` header) as explicitly retryable, and be conservative with `500`.

## Layered Timeout Budgets

A timeout is an upper bound on how long a caller is willing to wait before reclaiming its resources and declaring failure. Setting a single timeout at the edge of your system is not enough. Every hop in a request path must have an explicit timeout, and **outer layers must strictly exceed the sum of the inner layers they wait on**.

```mermaid
flowchart LR
    CLIENT["Client / Browser (Budget: 20s)"] -->|"HTTP Request"| PROXY["Reverse Proxy (Timeout: 18s)"]
    PROXY -->|"Forward"| API["DocuFlow API Server (requestTimeout: 15s, headersTimeout: 10s)"]
    API -->|"Pool Acquire: 2s + SQL: 5s"| PG["PostgreSQL 17 (statement_timeout: 5s)"]
    API -->|"Connect: 2s + Read: 4s"| S3["S3 Object Storage (Attempt: 4s)"]
    API -->|"Command: 300ms"| REDIS["Redis 7 Cache (Fail-Open: 300ms)"]
```

Study the layering carefully:

1. **Client / Browser (20 s)**: Longest budget so the user receives a structured JSON error from the API rather than a raw browser network abort whenever possible.
2. **Reverse Proxy / Load Balancer (18 s)**: Slightly shorter than the client, slightly longer than the API server so the API can cleanly send a `503` or `504` before the proxy forcefully resets the upstream TCP connection.
3. **Node.js HTTP Server (`headersTimeout: 10s`, `requestTimeout: 15s`)**: Protects the API process from slowloris clients that trickle headers one byte per second and caps total time spent waiting on a single HTTP exchange.
4. **PostgreSQL Driver (`connectionTimeoutMillis: 2s`, `statement_timeout: 5s`)**:
   - `connectionTimeoutMillis` caps how long a request waits for a free pool slot. If the pool is full for 2 seconds, fail fast instead of queueing thousands of promises in V8 heap memory.
   - `statement_timeout` runs **inside PostgreSQL**. This is crucial: if your Node.js code merely rejects a `Promise.race` timer after 5 seconds without cancelling the SQL query on the server, PostgreSQL keeps scanning millions of rows in the background, starving other tenants. Setting `statement_timeout` forces PostgreSQL itself to abort the query and release locks.
5. **Redis Cache (`300 ms`)**: A cache exists to make requests faster. Waiting 5 seconds for a stalled cache defeats its entire purpose; fail fast in 200–300 ms and fall back to PostgreSQL.
6. **S3 / External HTTP APIs (`2 s` connect, `4 s` request)**: Separates **connect timeout** (TCP + TLS handshake, which should fail fast when a host is unreachable) from **request/read timeout** (waiting for headers and body bytes).

### Why Inverted Timeouts Cause "Zombie Work"

Suppose your reverse proxy times out at 5 seconds, while your API's PostgreSQL query has a 30-second timeout. At `t = 5s`, the proxy sends `504 Gateway Timeout` to the client and closes the connection. The client immediately retries. Meanwhile, the API server has no idea the client gave up and keeps executing the 30-second query—now twice, then three times, then ten times concurrently.

Whenever you propagate a request downstream, pass a **remaining deadline** (`deadline = start + budget`) rather than resetting a fresh fixed timeout on every retry attempt. If a handler has a 10-second budget and the first attempt took 8 seconds, the retry has at most 2 seconds left—not another full 10 seconds.

### Using `AbortSignal.timeout()` and `AbortSignal.any()` in Node.js 24

Modern Node.js 24 provides first-class cancellation primitives built directly into the runtime:

- `AbortSignal.timeout(ms)` creates an `AbortSignal` that automatically aborts with a `TimeoutError` (`err.name === 'TimeoutError'`) after `ms` milliseconds, and automatically cleans up its internal timer if the operation finishes early (avoiding unreferenced timer leaks).
- `AbortSignal.any([requestSignal, attemptSignal])` combines an outer caller cancellation (for example, the client disconnected) with a per-attempt timeout so either condition immediately aborts the downstream `fetch()` or SDK call.

```js
// Conceptual pattern: combining caller cancellation with per-attempt timeout
async function fetchWithDeadline(url, outerSignal, attemptMs = 2000) {
  const signal = AbortSignal.any([
    outerSignal,
    AbortSignal.timeout(attemptMs),
  ]);
  return fetch(url, { signal });
}
```

## The Mathematics of Retry Amplification and Retry Storms

Why do naive retries destroy recovering services? Two separate mathematical mechanisms are at work: **multiplicative amplification** across service layers and **synchronized waves** in time.

### 1. Multiplicative Retry Amplification

Suppose Service A calls Service B, and Service B calls Service C (or a database). If Service A retries up to 3 times (4 total attempts) and Service B also retries up to 3 times (4 total attempts), then a single incoming user request generates:

$$\text{Total attempts at C} = 4 \times 4 = 16$$

Add a browser or mobile SDK retrying 3 times in front of Service A, and one user click turns into $4 \times 4 \times 4 = 64$ calls hitting Service C at the exact moment Service C is already overloaded!

**Rule of thumb:** Only retry at **one layer** of a call stack whenever possible—usually the immediate caller of the flaky leaf dependency—and propagate a non-retryable error or explicit backpressure signal (`503` / `429`) upward rather than compounding retries at every tier.

### 2. Synchronized Retry Waves (Thundering Herd)

Suppose 200 concurrent requests fail at `t = 0 ms` because a primary database performed a 2-second failover. If every client uses fixed delay (`sleep(1000)`) or pure exponential backoff (`1000 ms`, `2000 ms`, `4000 ms`) without randomness:

- All 200 clients wake up at `t = 1000 ms` within the same millisecond and hammer the database simultaneously.
- The sudden spike saturates the connection pool again, so 150 fail.
- All 150 wake up in lockstep at `t = 3000 ms` and cause another spike.

The fix is **jitter**—deliberate randomness that spreads retries evenly across the backoff window.

### Comparing Backoff + Jitter Algorithms

Given base delay $b$, exponential cap $M$, and attempt number $n \in \{0, 1, 2, \dots\}$, let the uncapped exponential ceiling be:

$$C_n = \min(M, b \cdot 2^n)$$

1. **No Jitter (Pure Exponential)**: $\text{sleep} = C_n$. Clusters retries into synchronized spikes. Avoid in production.
2. **Full Jitter (AWS Architecture Standard)**:
   $$\text{sleep} = \text{random}(0, C_n)$$
   Spreads retries uniformly across the entire `[0, C_n]` interval. Empirically produces the lowest total downstream contention and fastest completion time under heavy load.
3. **Equal Jitter**:
   $$\text{sleep} = \frac{C_n}{2} + \text{random}\left(0, \frac{C_n}{2}\right)$$
   Guarantees at least half the backoff delay so callers never retry immediately at `0 ms`, at the cost of slightly higher clustering than full jitter.
4. **Decorrelated Jitter**:
   $$\text{sleep}_n = \min\left(M, \text{random}(b, \text{sleep}_{n-1} \cdot 3)\right)$$
   Bases the next wait on the previous actual sleep rather than purely on attempt index.

In almost all backend HTTP and worker clients, **exponential backoff with full jitter** is the clean default.

### Retry Budgets: Bounding Fleet-Wide Retry Load

Even with full jitter, if a dependency is completely down for 5 minutes and every incoming request performs 3 retries, your fleet still sends **4x normal traffic** (100% original + 300% retries) to a dead service.

A **retry budget** (popularized by Google SRE and Finagle/Envoy) caps retries as a percentage of total traffic—typically **10% to 20%**—using a sliding window or token bucket:

- Every normal request adds `0.1` tokens (or `1` token per 10 requests) up to a maximum bucket size (say `maxTokens = 20`, allowing brief isolated blips to retry even at low traffic).
- Every retry consumes `1.0` token.
- If the bucket has `< 1` token, the client **skips retrying and fails fast**.

When 1% of requests experience transient packet loss, the budget stays full and 100% of transient errors recover invisibly. When 80% of requests fail because PostgreSQL or S3 is down, the retry budget drains in seconds and throttles retry overhead to at most +10% above baseline traffic—preventing retry storms entirely.

## Runnable Experiment: Timeout Budgets and Retry-Storm Simulation

Let's prove these mechanics experimentally using only Node.js 24 built-ins. You will simulate a downstream dependency with a fixed concurrency capacity (`capacity = 8`) that experiences a brief latency spike. You will compare:

1. **Unbounded, unjittered retries** (3 retries, fixed 100 ms backoff, no retry budget)
2. **Deadline-aware, full-jittered retries with a 15% retry budget and `AbortSignal.timeout()`**

Save the following script as `retry-storm-lab.mjs` in a scratch folder (requires **Node.js 24 built-ins only**, zero external packages):

**Build `fault-tolerance-timeouts-retries-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · retry-storm-lab.mjs.** Add this immediately after the preceding part in `fault-tolerance-timeouts-retries-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-fault-tolerance-timeouts-retries-0166
// retry-storm-lab.mjs
// Run with: node retry-storm-lab.mjs
import { setTimeout as delay } from 'node:timers/promises';

class SimulatedDependency {
  constructor(capacity) {
    this.capacity = capacity;
    this.inFlight = 0;
    this.peakInFlight = 0;
    this.totalCalls = 0;
    this.rejectedCalls = 0;
    this.overloadedUntil = 0;
  }

  triggerBrownout(durationMs) {
    this.overloadedUntil = performance.now() + durationMs;
  }

  async handleRequest(signal) {
    this.totalCalls++;
    this.inFlight++;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);

    try {
      const now = performance.now();
      const inBrownout = now < this.overloadedUntil;

```

**Check this part.** Run with: node retry-storm-lab.mjs import { setTimeout as delay } from 'node:timers/promises'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-fault-tolerance-timeouts-retries-0166-practice-1" type="testing-challenge" title="Verify the failure boundary in fault-tolerance-timeouts-retries-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `fault-tolerance-timeouts-retries-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · Queueing penalty when callers exceed dependency capacity.** Add this immediately after the preceding part in `fault-tolerance-timeouts-retries-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-fault-tolerance-timeouts-retries-0166
      // Queueing penalty when callers exceed dependency capacity
      const overloadPenalty =
        this.inFlight > this.capacity ? (this.inFlight - this.capacity) * 25 : 0;
      const serviceTimeMs = (inBrownout ? 220 : 20) + overloadPenalty;

      await delay(serviceTimeMs, undefined, { signal });

      if (inBrownout || this.inFlight > this.capacity * 1.5) {
        this.rejectedCalls++;
        const err = new Error('503 Service Unavailable');
        err.retryable = true;
        throw err;
      }

      return { ok: true, serviceTimeMs };
    } finally {
      this.inFlight--;
    }
  }
}

class RetryBudget {
  constructor({ maxTokens = 10, refillPerRequest = 0.15 } = {}) {
    this.maxTokens = maxTokens;
    this.tokens = maxTokens;
    this.refillPerRequest = refillPerRequest;
  }

```

**Check this part.** Queueing penalty when callers exceed dependency capacity this.inFlight > this.capacity ? (this.inFlight - this.capacity) * 25 : 0; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · recordRequest() {.** Add this immediately after the preceding part in `fault-tolerance-timeouts-retries-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-fault-tolerance-timeouts-retries-0166
  recordRequest() {
    this.tokens = Math.min(this.maxTokens, this.tokens + this.refillPerRequest);
  }

  tryConsumeRetry() {
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

async function runClientNaive(dep, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await dep.handleRequest(AbortSignal.timeout(120));
    } catch (err) {
      if (attempt === maxRetries) throw err;
      // Fixed delay with ZERO jitter — causes synchronized retry spikes
      await delay(80);
    }
  }
}

async function runClientResilient(dep, budget, { maxRetries = 3, deadlineMs = 450 } = {}) {
  const deadline = performance.now() + deadlineMs;
  budget.recordRequest();

```

**Check this part.** this.tokens = Math.min(this.maxTokens, this.tokens + this.refillPerRequest); async function runClientNaive(dep, maxRetries = 3) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · for (let attempt = 0; attempt <= maxRetries; attempt++) {.** Add this immediately after the preceding part in `fault-tolerance-timeouts-retries-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-fault-tolerance-timeouts-retries-0166
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remaining = deadline - performance.now();
    if (remaining <= 15) {
      throw new Error('DeadlineExceeded');
    }

    const attemptTimeout = Math.min(120, Math.floor(remaining));
    try {
      return await dep.handleRequest(AbortSignal.timeout(attemptTimeout));
    } catch (err) {
      const isRetryable =
        err?.retryable === true ||
        err?.name === 'TimeoutError' ||
        err?.cause?.name === 'TimeoutError';
      if (!isRetryable || attempt === maxRetries) throw err;
      if (!budget.tryConsumeRetry()) {
        throw new Error('RetryBudgetExhausted');
      }

      // Exponential backoff with full jitter, clamped to remaining deadline
      const cap = Math.min(250, 40 * 2 ** attempt);
      const jitteredSleep = Math.floor(Math.random() * cap);
      const timeLeft = deadline - performance.now();
      if (jitteredSleep >= timeLeft) throw new Error('DeadlineExceeded');
      await delay(jitteredSleep);
    }
  }
}

```

**Check this part.** for (let attempt = 0; attempt <= maxRetries; attempt++) { const remaining = deadline - performance.now(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-fault-tolerance-timeouts-retries-0166-practice-2" type="testing-challenge" title="Verify the failure boundary in fault-tolerance-timeouts-retries-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `fault-tolerance-timeouts-retries-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · async function simulateScenario(name, runner) {.** Add this immediately after the preceding part in `fault-tolerance-timeouts-retries-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-fault-tolerance-timeouts-retries-0166
async function simulateScenario(name, runner) {
  const dep = new SimulatedDependency(8);
  dep.triggerBrownout(180);

  let succeeded = 0;
  let failed = 0;
  const start = performance.now();

  // Launch 60 client requests in 3 staggered waves
  const tasks = [];
  for (let wave = 0; wave < 3; wave++) {
    for (let i = 0; i < 20; i++) {
      tasks.push(
        runner(dep)
          .then(() => {
            succeeded++;
          })
          .catch(() => {
            failed++;
          }),
      );
    }
    await delay(90);
  }

  await Promise.all(tasks);
  const elapsedMs = Math.round(performance.now() - start);

```

**Check this part.** async function simulateScenario(name, runner) { const dep = new SimulatedDependency(8); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · console.log(`\n=== ${name} ===`);.** Add this immediately after the preceding part in `fault-tolerance-timeouts-retries-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-fault-tolerance-timeouts-retries-0166
  console.log(`\n=== ${name} ===`);
  console.log(`Elapsed:        ${elapsedMs} ms`);
  console.log(`Succeeded:      ${succeeded} / 60`);
  console.log(`Failed:         ${failed} / 60`);
  console.log(`Total DB calls: ${dep.totalCalls} (amplification: ${(dep.totalCalls / 60).toFixed(2)}x)`);
  console.log(`Peak in-flight: ${dep.peakInFlight} (capacity: ${dep.capacity})`);
}

await simulateScenario('Naive Fixed Retries (No Jitter, No Budget)', (dep) =>
  runClientNaive(dep, 3),
);

const budget = new RetryBudget({ maxTokens: 8, refillPerRequest: 0.15 });
await simulateScenario('Resilient (Deadline + Full Jitter + 15% Retry Budget)', (dep) =>
  runClientResilient(dep, budget),
);
```

**Check this part.** console.log(`\n=== ${name} ===`); console.log(`Elapsed:        ${elapsedMs} ms`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-fault-tolerance-timeouts-retries-0166" file="fault-tolerance-timeouts-retries-lab.mjs" title="Complete fault-tolerance-timeouts-retries-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// retry-storm-lab.mjs
// Run with: node retry-storm-lab.mjs
import { setTimeout as delay } from 'node:timers/promises';

class SimulatedDependency {
  constructor(capacity) {
    this.capacity = capacity;
    this.inFlight = 0;
    this.peakInFlight = 0;
    this.totalCalls = 0;
    this.rejectedCalls = 0;
    this.overloadedUntil = 0;
  }

  triggerBrownout(durationMs) {
    this.overloadedUntil = performance.now() + durationMs;
  }

  async handleRequest(signal) {
    this.totalCalls++;
    this.inFlight++;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);

    try {
      const now = performance.now();
      const inBrownout = now < this.overloadedUntil;

      // Queueing penalty when callers exceed dependency capacity
      const overloadPenalty =
        this.inFlight > this.capacity ? (this.inFlight - this.capacity) * 25 : 0;
      const serviceTimeMs = (inBrownout ? 220 : 20) + overloadPenalty;

      await delay(serviceTimeMs, undefined, { signal });

      if (inBrownout || this.inFlight > this.capacity * 1.5) {
        this.rejectedCalls++;
        const err = new Error('503 Service Unavailable');
        err.retryable = true;
        throw err;
      }

      return { ok: true, serviceTimeMs };
    } finally {
      this.inFlight--;
    }
  }
}

class RetryBudget {
  constructor({ maxTokens = 10, refillPerRequest = 0.15 } = {}) {
    this.maxTokens = maxTokens;
    this.tokens = maxTokens;
    this.refillPerRequest = refillPerRequest;
  }

  recordRequest() {
    this.tokens = Math.min(this.maxTokens, this.tokens + this.refillPerRequest);
  }

  tryConsumeRetry() {
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

async function runClientNaive(dep, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await dep.handleRequest(AbortSignal.timeout(120));
    } catch (err) {
      if (attempt === maxRetries) throw err;
      // Fixed delay with ZERO jitter — causes synchronized retry spikes
      await delay(80);
    }
  }
}

async function runClientResilient(dep, budget, { maxRetries = 3, deadlineMs = 450 } = {}) {
  const deadline = performance.now() + deadlineMs;
  budget.recordRequest();

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remaining = deadline - performance.now();
    if (remaining <= 15) {
      throw new Error('DeadlineExceeded');
    }

    const attemptTimeout = Math.min(120, Math.floor(remaining));
    try {
      return await dep.handleRequest(AbortSignal.timeout(attemptTimeout));
    } catch (err) {
      const isRetryable =
        err?.retryable === true ||
        err?.name === 'TimeoutError' ||
        err?.cause?.name === 'TimeoutError';
      if (!isRetryable || attempt === maxRetries) throw err;
      if (!budget.tryConsumeRetry()) {
        throw new Error('RetryBudgetExhausted');
      }

      // Exponential backoff with full jitter, clamped to remaining deadline
      const cap = Math.min(250, 40 * 2 ** attempt);
      const jitteredSleep = Math.floor(Math.random() * cap);
      const timeLeft = deadline - performance.now();
      if (jitteredSleep >= timeLeft) throw new Error('DeadlineExceeded');
      await delay(jitteredSleep);
    }
  }
}

async function simulateScenario(name, runner) {
  const dep = new SimulatedDependency(8);
  dep.triggerBrownout(180);

  let succeeded = 0;
  let failed = 0;
  const start = performance.now();

  // Launch 60 client requests in 3 staggered waves
  const tasks = [];
  for (let wave = 0; wave < 3; wave++) {
    for (let i = 0; i < 20; i++) {
      tasks.push(
        runner(dep)
          .then(() => {
            succeeded++;
          })
          .catch(() => {
            failed++;
          }),
      );
    }
    await delay(90);
  }

  await Promise.all(tasks);
  const elapsedMs = Math.round(performance.now() - start);

  console.log(`\n=== ${name} ===`);
  console.log(`Elapsed:        ${elapsedMs} ms`);
  console.log(`Succeeded:      ${succeeded} / 60`);
  console.log(`Failed:         ${failed} / 60`);
  console.log(`Total DB calls: ${dep.totalCalls} (amplification: ${(dep.totalCalls / 60).toFixed(2)}x)`);
  console.log(`Peak in-flight: ${dep.peakInFlight} (capacity: ${dep.capacity})`);
}

await simulateScenario('Naive Fixed Retries (No Jitter, No Budget)', (dep) =>
  runClientNaive(dep, 3),
);

const budget = new RetryBudget({ maxTokens: 8, refillPerRequest: 0.15 });
await simulateScenario('Resilient (Deadline + Full Jitter + 15% Retry Budget)', (dep) =>
  runClientResilient(dep, budget),
);
```
::::
Run the experiment:

```bash
node retry-storm-lab.mjs
```

Example output (exact numbers vary slightly due to jitter randomness):

```text
=== Naive Fixed Retries (No Jitter, No Budget) ===
Elapsed:        912 ms
Succeeded:      0 / 60
Failed:         60 / 60
Total DB calls: 240 (amplification: 4.00x)
Peak in-flight: 40 (capacity: 8)

=== Resilient (Deadline + Full Jitter + 15% Retry Budget) ===
Elapsed:        431 ms
Succeeded:      40 / 60
Failed:         20 / 60
Total DB calls: 76 (amplification: 1.27x)
Peak in-flight: 20 (capacity: 8)
```

Look closely at what just happened. Both scenarios experienced the **exact same 180 ms brownout** on the exact same dependency:

- Under **naive fixed retries**, Wave 1 hit the brownout, timed out together, and slammed the dependency with 4x traffic right as Wave 2 and Wave 3 arrived. In-flight concurrency exploded to `40` (5x capacity), pushing the queueing latency penalty past the 120 ms timeout even *after* the brownout ended! **All 60 requests failed**, and the dependency absorbed 240 calls.
- Under **deadline-aware jittered retries with a retry budget**, Wave 1 shed its excess retries early once the 15% budget ran out. Total amplification stayed at `1.27x`. When the brownout ended at 180 ms, the dependency was no longer buried under retry traffic, so Waves 2 and 3 sailed through with **40 / 60 requests succeeding** in less than half the elapsed time.

## Worked Trade-Offs: Timeout Values and Hedged Requests

Choosing timeout values always involves a tension between **false positives** (aborting a slow request that would have succeeded 100 ms later) and **resource exhaustion** (holding connections open too long during a real outage):

- **How to pick initial timeouts**: Start from your latency distribution (which we will measure with histograms in [Structured Logging, Request Correlation, Metrics, and Distributed Tracing](/lesson/logging-metrics-distributed-tracing)). If your PostgreSQL query p99 latency is 80 ms, a `statement_timeout` of `5000 ms` gives over 60x headroom for occasional cold caches while guaranteeing no runaway query holds a connection for minutes.
- **When to use hedged requests instead of retries**: For strictly read-only, idempotent queries with extreme tail latency requirements, some high-scale systems send a second "hedged" request to another replica if the first request has not responded by p95 latency (for example, 50 ms), taking whichever reply arrives first and cancelling the other. Hedging reduces p99 latency dramatically, but adds ~5% extra load—only use it on read replicas with ample headroom and strict budgets.

## Common Mistakes and Production Failure Scenarios

1. **Setting `Promise.race` timeouts without cancelling the underlying I/O**: Racing a `fetch()` or SQL query against `setTimeout` frees the caller's `await`, but leaks the underlying socket and keeps the remote server working on an abandoned request. Always pass an `AbortSignal` to HTTP clients and set server-side `statement_timeout` on PostgreSQL.
2. **Retrying non-idempotent writes on timeout**: A client posts `POST /api/v1/workspaces/acme/documents`, times out after 5 seconds because the response packet was dropped, and automatically retries without an `Idempotency-Key`. Now either duplicate records are created or a spurious `409 Conflict` breaks the client workflow.
3. **Ignoring `Retry-After` headers**: When an upstream API or rate limiter returns `429 Too Many Requests` or `503 Service Unavailable` with `Retry-After: 5`, ignoring that header and retrying after 200 ms often triggers longer IP bans or deeper overload.
4. **Infinite retries inside background workers**: A malformed PDF that crashes the parser every time is a permanent poison pill, not a transient fault. Always enforce `maxAttempts` and route exhausted jobs to a Dead Letter Queue (as built in [DocuFlow Milestone 6: Real PDF and Text Extraction, Retries, and DLQ Handling](/lesson/docuflow-pdf-extraction-pipeline)).
5. **Forgetting connect timeouts**: In Node.js, if a firewall drops SYN packets silently, `connect()` can stall for over a minute unless both connect and overall request timeouts are configured on your HTTP agent and database pool.

## Exercises and Knowledge Checks

1. **Amplification math**: A mobile app retries failed HTTP calls up to 2 times. The API gateway retries 503s up to 2 times. The NestJS service retries S3 calls up to 3 times. How many total S3 requests can a single user action generate during an S3 brownout? Which layer(s) should own the retry?
2. **Extend the simulation**: Modify `retry-storm-lab.mjs` to add a third scenario using **equal jitter** (`cap / 2 + Math.random() * (cap / 2)`) and compare `Total DB calls`, `Peak in-flight`, and `Succeeded` against full jitter over 10 runs.
3. **Classify DocuFlow errors**: For each error below, state whether DocuFlow should retry, fail fast, or degrade:
   - PostgreSQL returns SQLSTATE `23505` (unique constraint violation on document title).
   - PostgreSQL returns SQLSTATE `40P01` (deadlock detected during concurrent quota update).
   - Redis throws `ECONNREFUSED` during `GET /api/v1/workspaces/acme/counts`.
   - S3 returns `503 SlowDown` while the background worker fetches a PDF.
4. **Verify timeout layering**: Suppose DocuFlow's reverse proxy has a 10-second upstream timeout, `server.requestTimeout` is 15 seconds, and PostgreSQL `statement_timeout` is 20 seconds. Trace step by step what happens when a slow search query takes 18 seconds. How would you reorder those three values?

## References and Further Reading

- [Google SRE Book: Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/)
- [AWS Architecture Blog: Exponential Backoff and Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
- [Node.js Documentation: `AbortSignal.timeout()` and `AbortSignal.any()`](https://nodejs.org/api/globals.html#class-abortsignal)
- [PostgreSQL Documentation: Client Connection Defaults (`statement_timeout`)](https://www.postgresql.org/docs/current/runtime-config-client.html)
