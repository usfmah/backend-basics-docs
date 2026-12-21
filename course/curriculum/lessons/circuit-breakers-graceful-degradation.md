## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed:

- [Fault Tolerance, Error Classification, Timeouts, and Retry Storms](/lesson/fault-tolerance-timeouts-retries) (layered timeout budgets, jittered backoff, and retry amplification)
- [Connection Pooling, Schema Migrations, and Advisory Locks](/lesson/connection-pooling-migrations) (bounded database pools and saturation)
- [Cache Stampedes, Stale Data, and Redis Internals and Failure Modes](/lesson/cache-stampedes-consistency-redis) (fail-open cache design)
- [Rate Limiting, Secure Configuration, and Secrets Management](/lesson/rate-limiting-secrets-config) (concurrency limits and `429`/`503` responses)

By the end of this lesson, you will be able to:

1. Explain the three-state **Circuit Breaker** state machine (`CLOSED`, `OPEN`, `HALF_OPEN`) and compare consecutive-failure triggers against sliding failure-rate windows.
2. Isolate dependency failures using **Bulkheads** (separate connection pools and concurrency semaphores) so one broken downstream service cannot starve unrelated endpoints.
3. Implement **Load Shedding** to reject excess traffic early with `503 Service Unavailable` and `Retry-After` to protect tail latency for admitted requests.
4. Design **Graceful Degradation** fallbacks—such as serving DocuFlow workspace counts directly from PostgreSQL when Redis is unavailable.
5. Build and test a complete, self-contained three-state Circuit Breaker with sliding-window failure tracking in Node.js 24.

## The Motivating Problem: Why Timeouts Alone Still Burn Capacity

In [Fault Tolerance, Error Classification, Timeouts, and Retry Storms](/lesson/fault-tolerance-timeouts-retries), you learned how to put strict timeouts on every network call. Now imagine Redis or an external webhook/OCR service goes completely unresponsive, dropping every packet.

Even with a 2-second timeout on every call, calculate what happens at 200 requests per second:

- Every second, 200 new requests dial the dead service and hang for 2 full seconds before throwing `TimeoutError`.
- By Little's Law ($L = \lambda \cdot W$), at steady state there are $200 \times 2 = 400$ open sockets, pending promises, and timer handles sitting idle waiting for a dependency you *already know* is broken.
- Every single user experiences a mandatory 2-second stall on every page load—even if your code has a fallback ready.
- Worse, your server keeps sending 200 connection attempts per second into a dependency that may be trying to restart and recover its own state.

Timeouts bound the blast radius of **one** call. To protect the whole system across **thousands** of calls, you need four complementary patterns: **Circuit Breakers**, **Bulkheads**, **Load Shedding**, and **Graceful Degradation**.

## Circuit Breakers: Stopping Calls to a Failing Dependency

Borrowed directly from electrical engineering, a **Circuit Breaker** wraps calls to a downstream dependency and monitors their outcomes. When the dependency starts failing consistently, the breaker "trips" open and **immediately rejects subsequent calls locally in microseconds**—without opening a socket or waiting for a timeout. After a cooldown period, it lets a small probe through to check whether the dependency has recovered.

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN : "Failure threshold breached (e.g. >= 50% failed over window)"
    OPEN --> HALF_OPEN : "Cooldown timer elapsed (e.g. 15s)"
    HALF_OPEN --> CLOSED : "Probe request(s) succeed"
    HALF_OPEN --> OPEN : "Probe request fails (reset cooldown)"
```

### The Three States Explained

1. **`CLOSED` (Normal Operation)**:
   - Every request passes through to the underlying dependency.
   - The breaker records successes and failures (specifically **dependency failures** like timeouts, `ECONNREFUSED`, and `5xx`—never domain `4xx` errors like `404 Not Found` or `400 Bad Request`).
   - When the failure threshold is crossed, the breaker transitions to `OPEN` and records `openedAt = now`.

2. **`OPEN` (Fail Fast)**:
   - Requests do **not** call the dependency at all. The breaker immediately throws `CircuitOpenError` (or triggers a fallback) in `< 0.1 ms`.
   - This accomplishes two things at once: callers stop waiting 2 seconds per request, and the struggling dependency gets breathing room to restart, flush queues, or complete failover.
   - Once `now - openedAt >= cooldownMs`, the breaker transitions to `HALF_OPEN`.

3. **`HALF_OPEN` (Controlled Recovery Probe)**:
   - The breaker allows **only a strictly bounded number of probe requests** (often 1, or a small configurable `halfOpenMaxProbes` such as 2–3) to reach the dependency. All other concurrent requests while the probe is in flight continue to fail fast!
   - Why limit probes? If 500 requests arrive the millisecond the cooldown expires and all 500 rush into `HALF_OPEN` at once, you have recreated a thundering herd that immediately crashes the freshly restarted dependency.
   - If the probe succeeds (`successThreshold` consecutive probe successes), the breaker resets counters and transitions back to `CLOSED`.
   - If the probe fails, the breaker immediately flips back to `OPEN` and restarts the cooldown timer (optionally with exponential cooldown backoff).

### Consecutive Failures vs. Sliding Failure-Rate Windows

How should a `CLOSED` circuit decide when to trip? There are two classic strategies:

- **Consecutive failure count** (e.g., trip after 5 failures in a row): Simple to implement, zero memory overhead. Weakness: if a dependency is failing 80% of requests (4 fails, 1 success, 4 fails, 1 success), the counter resets to 0 on every lucky success and the circuit **never opens**, even though the service is clearly broken.
- **Sliding window failure rate** (e.g., trip when at least `minRequests = 10` calls occurred in the last 30 seconds AND `failureRate >= 0.50`): Catches partial brownouts accurately without tripping on a single isolated glitch during low traffic (thanks to `minRequests`).

In production services, a **count-based ring buffer** (the last $N$ calls, e.g., $N = 20$) or a **time-bucketed sliding window** (e.g., 10 buckets of 3 seconds each) handles both quiet periods and partial outages far more reliably than a naive consecutive counter.

## Bulkheads: Isolating Failure Domains

A ship's hull is divided into watertight compartments called **bulkheads**. If a reef punctures compartment #3, only compartment #3 floods; the rest of the ship stays afloat.

In a backend process, shared resource pools without bulkheads let one noisy endpoint sink the entire server:

- **Connection pool exhaustion**: If both interactive user queries (`/api/v1/workspaces/:id/documents`) and a heavy background analytics export share the same 10-connection PostgreSQL `Pool`, the analytics export can hold all 10 connections for 5 seconds, stalling every interactive user request.
- **Concurrency slot exhaustion**: If uploading 10 MB PDFs and fetching lightweight workspace metadata share an unbounded in-process worker pool or HTTP agent, a burst of slow S3 uploads can exhaust memory or file descriptors across the entire API.

```mermaid
flowchart TD
    IN["Incoming DocuFlow Traffic"] --> API_BH["Interactive API Bulkhead (Max 100 concurrent, PG Pool: 10)"]
    IN --> UPLOAD_BH["S3 Upload Bulkhead (Max 16 concurrent, S3 Agent: 16 sockets)"]
    WORKER["Background Ingestion Worker"] --> WORKER_BH["Worker Bulkhead (Max 4 concurrent jobs, PG Pool: 4)"]
    API_BH --> PG["PostgreSQL 17"]
    WORKER_BH --> PG
    UPLOAD_BH --> S3["S3 Object Storage"]
```

You enforce bulkheads at two levels:

1. **Separate client pools**: Give the interactive HTTP server its own PostgreSQL `Pool` (e.g., `max: 10`) and the background worker or admin reporting jobs a separate bounded `Pool` (e.g., `max: 4`), ensuring total connections across all pools stay comfortably below PostgreSQL's `max_connections`.
2. **In-process concurrency semaphores**: Wrap expensive operations (such as PDF extraction, `scrypt` password hashing, or outbound webhook calls) in a semaphore with a fixed `maxConcurrent` limit and a bounded wait queue (`maxQueued`). When both active slots and queue slots are full, reject immediately rather than letting memory grow without bound.

## Load Shedding: Protecting Tail Latency Under Overload

Every server has a physical throughput ceiling (say 400 requests/second on a 2-vCPU container). What happens when 800 requests/second arrive?

Without load shedding, your server accepts all 800 connections into memory. Queue lengths grow linearly with time. Latency climbs from 20 ms to 500 ms to 8 seconds to 20 seconds. Eventually **every single request times out**, so **goodput** (useful work completed within clients' deadlines) collapses to **zero**—even though the server is burning 100% CPU.

**Load shedding** deliberately refuses excess work at the front door so that the requests you *do* admit finish fast and cleanly:

- Track active in-flight requests (or event-loop lag via `monitorEventLoopDelay` from `node:perf_hooks`).
- When `inFlight >= maxConcurrentRequests` (or event loop p99 lag exceeds, say, `150 ms`), immediately return HTTP **`503 Service Unavailable`** with a **`Retry-After: 2`** header.
- **Priority shedding (criticality tiers)**: Never shed health checks (`/health/live`) or critical auth/logout endpoints at the same threshold as expensive search or analytics queries. Shed low-priority traffic (like search or batch exports) at 75% saturation, and shed normal writes only at 95% saturation.

Think about the user impact: if 800 req/s hit a 400 req/s server:
- **Without load shedding**: 0 req/s succeed (all 800 time out).
- **With load shedding**: 400 req/s succeed in 30 ms, and 400 req/s receive a clean `503` in 1 ms. Half your users get a flawless experience instead of everyone getting an outage.

## Graceful Degradation: Bending Without Breaking

Not every feature in a backend has equal business criticality. **Graceful degradation** means designing non-critical dependencies so their failure reduces quality or speed slightly rather than breaking core user workflows.

Consider DocuFlow's dependencies and their degradation modes:

| Dependency | Criticality | Failure Behavior | Graceful Degradation Strategy |
| :--- | :--- | :--- | :--- |
| **PostgreSQL 17** | Core system of record | Cannot serve durable writes or authenticated workspace lookups | Fail readiness (`/health/ready` returns `503`) so load balancer routes traffic to healthy replicas; return `503` cleanly. |
| **Redis 7 Cache** | Latency optimization (`counts` endpoint) | Redis restarts or network drops | **Fail-open** with short timeout (300 ms) + circuit breaker. Skip Redis and query PostgreSQL directly (`source: "database"`), keeping `GET /counts` returning `200 OK`. |
| **S3 Object Storage** | Critical for uploads/downloads; non-critical for metadata/search | S3 brownout | Circuit breaker trips for S3 calls; `POST /uploads` returns `503`, while listing documents, searching indexed text, and logging in keep working at 100%. |
| **Outbound Webhooks** | Asynchronous integration | Customer webhook endpoint is down | Transactional outbox stores events durably in PostgreSQL; worker retries with backoff and per-endpoint circuit isolation without slowing document ingestion. |

Notice how **Circuit Breaker + Graceful Degradation** work together in DocuFlow's Redis layer:
1. When Redis is healthy, `GET /api/v1/workspaces/:id/counts` hits Redis in 1 ms (`source: "cache"`).
2. If Redis dies, the first few requests time out in 300 ms and fall back to PostgreSQL (`source: "database"`).
3. Once the Redis circuit breaker trips `OPEN`, subsequent requests do not even waste 300 ms attempting to contact Redis—they skip straight to PostgreSQL in 8 ms until the 15-second cooldown probes whether Redis has come back online.

## Runnable Lab: Three-State Circuit Breaker with Sliding Window and Fallback

Let's build a production-grade, dependency-free **Circuit Breaker** in Node.js 24 and watch it transition through `CLOSED -> OPEN -> HALF_OPEN -> OPEN -> HALF_OPEN -> CLOSED`, complete with a graceful degradation fallback.

Save this file as `circuit-breaker-lab.mjs` (uses **Node.js 24 built-ins only**):

**Build `circuit-breakers-graceful-degradation-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 9 · circuit-breaker-lab.mjs.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
// circuit-breaker-lab.mjs
// Run with: node circuit-breaker-lab.mjs
import { setTimeout as delay } from 'node:timers/promises';

export class CircuitOpenError extends Error {
  constructor(name, retryAfterMs) {
    super(`Circuit "${name}" is OPEN; retry after ${retryAfterMs}ms`);
    this.name = 'CircuitOpenError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitBreaker {
  constructor({
    name,
    windowSize = 10,
    minCalls = 4,
    failureRateThreshold = 0.5,
    cooldownMs = 200,
    halfOpenMaxProbes = 1,
    successThreshold = 2,
    isDependencyFailure = () => true,
  }) {
    this.name = name;
    this.windowSize = windowSize;
    this.minCalls = minCalls;
    this.failureRateThreshold = failureRateThreshold;
    this.cooldownMs = cooldownMs;
    this.halfOpenMaxProbes = halfOpenMaxProbes;
    this.successThreshold = successThreshold;
    this.isDependencyFailure = isDependencyFailure;
```

**Check this part.** Run with: node circuit-breaker-lab.mjs import { setTimeout as delay } from 'node:timers/promises'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-circuit-breakers-graceful-degradation-0135-practice-1" type="testing-challenge" title="Verify the failure boundary in circuit-breakers-graceful-degradation-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `circuit-breakers-graceful-degradation-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 9 · this.state = 'CLOSED';.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135

    this.state = 'CLOSED';
    this.outcomes = []; // Ring buffer of booleans: true = success, false = failure
    this.openedAt = 0;
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
  }

  getState() {
    if (this.state === 'OPEN' && performance.now() - this.openedAt >= this.cooldownMs) {
      this.transition('HALF_OPEN');
    }
    return this.state;
  }

```

**Check this part.** this.outcomes = []; // Ring buffer of booleans: true = success, false = failure this.halfOpenInFlight = 0; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 9 · transition(nextState) {.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
  transition(nextState) {
    if (this.state !== nextState) {
      console.log(`[breaker:${this.name}] ${this.state} -> ${nextState}`);
      this.state = nextState;
      if (nextState === 'OPEN') {
        this.openedAt = performance.now();
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      } else if (nextState === 'HALF_OPEN') {
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      } else if (nextState === 'CLOSED') {
        this.outcomes = [];
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      }
    }
  }

```

**Check this part.** if (this.state !== nextState) { console.log(`[breaker:${this.name}] ${this.state} -> ${nextState}`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 9 · recordOutcome(succeeded) {.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
  recordOutcome(succeeded) {
    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      if (succeeded) {
        this.halfOpenSuccesses++;
        if (this.halfOpenSuccesses >= this.successThreshold) {
          this.transition('CLOSED');
        }
      } else {
        this.transition('OPEN');
      }
      return;
    }

    if (this.state === 'CLOSED') {
      this.outcomes.push(succeeded);
      if (this.outcomes.length > this.windowSize) {
        this.outcomes.shift();
      }
      if (this.outcomes.length >= this.minCalls) {
        const failures = this.outcomes.filter((ok) => !ok).length;
        const rate = failures / this.outcomes.length;
        if (rate >= this.failureRateThreshold) {
          this.transition('OPEN');
        }
      }
    }
  }

```

**Check this part.** recordOutcome(succeeded) { if (this.state === 'HALF_OPEN') { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 9 · async execute(action, fallback) {.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
  async execute(action, fallback) {
    const current = this.getState();

    if (current === 'OPEN') {
      const retryAfterMs = Math.max(
        0,
        Math.ceil(this.cooldownMs - (performance.now() - this.openedAt)),
      );
      if (fallback) return fallback(new CircuitOpenError(this.name, retryAfterMs));
      throw new CircuitOpenError(this.name, retryAfterMs);
    }

    if (current === 'HALF_OPEN') {
      if (this.halfOpenInFlight >= this.halfOpenMaxProbes) {
        if (fallback) return fallback(new CircuitOpenError(this.name, 50));
        throw new CircuitOpenError(this.name, 50);
      }
      this.halfOpenInFlight++;
    }

```

**Check this part.** async execute(action, fallback) { const current = this.getState(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-circuit-breakers-graceful-degradation-0135-practice-2" type="testing-challenge" title="Verify the failure boundary in circuit-breakers-graceful-degradation-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `circuit-breakers-graceful-degradation-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 9 · const result = await action();.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
    try {
      const result = await action();
      this.recordOutcome(true);
      return result;
    } catch (err) {
      // Only count true dependency failures (not 404/400 business errors)
      if (this.isDependencyFailure(err)) {
        this.recordOutcome(false);
        if (fallback) return fallback(err);
      } else if (this.state === 'HALF_OPEN') {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
      throw err;
    }
  }
}

// --- Simulation: DocuFlow Redis Cache with PostgreSQL Fallback ---
let redisHealthy = true;
let redisCalls = 0;
let postgresFallbacks = 0;

```

**Check this part.** const result = await action(); this.recordOutcome(true); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 9 · async function readCountsFromRedis(workspaceId) {.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
async function readCountsFromRedis(workspaceId) {
  redisCalls++;
  await delay(5);
  if (!redisHealthy) {
    const err = new Error('ECONNREFUSED 127.0.0.1:56379');
    err.code = 'ECONNREFUSED';
    throw err;
  }
  return { workspaceId, total: 42, source: 'cache' };
}

async function readCountsFromPostgres(workspaceId) {
  postgresFallbacks++;
  await delay(12);
  return { workspaceId, total: 42, source: 'database' };
}

const redisBreaker = new CircuitBreaker({
  name: 'redis-counts',
  windowSize: 6,
  minCalls: 4,
  failureRateThreshold: 0.5,
  cooldownMs: 150,
  halfOpenMaxProbes: 1,
  successThreshold: 2,
  isDependencyFailure: (err) => err?.code === 'ECONNREFUSED' || err?.name === 'TimeoutError',
});

```

**Check this part.** async function readCountsFromRedis(workspaceId) { const err = new Error('ECONNREFUSED 127.0.0.1:56379'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 9 · async function getWorkspaceCounts(workspaceId) {.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
async function getWorkspaceCounts(workspaceId) {
  return redisBreaker.execute(
    () => readCountsFromRedis(workspaceId),
    () => readCountsFromPostgres(workspaceId),
  );
}

console.log('--- Phase 1: Redis healthy ---');
for (let i = 0; i < 3; i++) {
  const res = await getWorkspaceCounts('acme');
  console.log(`Req ${i + 1}: source=${res.source}, state=${redisBreaker.getState()}`);
}

console.log('\n--- Phase 2: Redis crashes (breaker should trip OPEN) ---');
redisHealthy = false;
for (let i = 0; i < 6; i++) {
  const res = await getWorkspaceCounts('acme');
  console.log(`Req ${i + 4}: source=${res.source}, state=${redisBreaker.getState()}`);
}
const callsAfterTrip = redisCalls;

console.log('\n--- Phase 3: While OPEN, zero calls hit Redis ---');
for (let i = 0; i < 5; i++) {
  await getWorkspaceCounts('acme');
}
console.log(`Extra Redis calls while OPEN: ${redisCalls - callsAfterTrip} (expected: 0)`);

```

**Check this part.** async function getWorkspaceCounts(workspaceId) { return redisBreaker.execute( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 9 · console.log('\n--- Phase 4: Cooldown elapses while Redis is STILL down ---');.** Add this immediately after the preceding part in `circuit-breakers-graceful-degradation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-circuit-breakers-graceful-degradation-0135
console.log('\n--- Phase 4: Cooldown elapses while Redis is STILL down ---');
await delay(170);
const failedProbe = await getWorkspaceCounts('acme');
console.log(`Probe result: source=${failedProbe.source}, state=${redisBreaker.getState()}`);

console.log('\n--- Phase 5: Redis recovers, cooldown elapses, 2 probes close circuit ---');
redisHealthy = true;
await delay(170);
for (let i = 0; i < 3; i++) {
  const res = await getWorkspaceCounts('acme');
  console.log(`Recovery req ${i + 1}: source=${res.source}, state=${redisBreaker.getState()}`);
}

console.log(
  `\nSummary: redisCalls=${redisCalls}, postgresFallbacks=${postgresFallbacks}, finalState=${redisBreaker.getState()}`,
);
```

**Check this part.** console.log('\n--- Phase 4: Cooldown elapses while Redis is STILL down ---'); const failedProbe = await getWorkspaceCounts('acme'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-circuit-breakers-graceful-degradation-0135" file="circuit-breakers-graceful-degradation-lab.mjs" title="Complete circuit-breakers-graceful-degradation-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// circuit-breaker-lab.mjs
// Run with: node circuit-breaker-lab.mjs
import { setTimeout as delay } from 'node:timers/promises';

export class CircuitOpenError extends Error {
  constructor(name, retryAfterMs) {
    super(`Circuit "${name}" is OPEN; retry after ${retryAfterMs}ms`);
    this.name = 'CircuitOpenError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitBreaker {
  constructor({
    name,
    windowSize = 10,
    minCalls = 4,
    failureRateThreshold = 0.5,
    cooldownMs = 200,
    halfOpenMaxProbes = 1,
    successThreshold = 2,
    isDependencyFailure = () => true,
  }) {
    this.name = name;
    this.windowSize = windowSize;
    this.minCalls = minCalls;
    this.failureRateThreshold = failureRateThreshold;
    this.cooldownMs = cooldownMs;
    this.halfOpenMaxProbes = halfOpenMaxProbes;
    this.successThreshold = successThreshold;
    this.isDependencyFailure = isDependencyFailure;

    this.state = 'CLOSED';
    this.outcomes = []; // Ring buffer of booleans: true = success, false = failure
    this.openedAt = 0;
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
  }

  getState() {
    if (this.state === 'OPEN' && performance.now() - this.openedAt >= this.cooldownMs) {
      this.transition('HALF_OPEN');
    }
    return this.state;
  }

  transition(nextState) {
    if (this.state !== nextState) {
      console.log(`[breaker:${this.name}] ${this.state} -> ${nextState}`);
      this.state = nextState;
      if (nextState === 'OPEN') {
        this.openedAt = performance.now();
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      } else if (nextState === 'HALF_OPEN') {
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      } else if (nextState === 'CLOSED') {
        this.outcomes = [];
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      }
    }
  }

  recordOutcome(succeeded) {
    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      if (succeeded) {
        this.halfOpenSuccesses++;
        if (this.halfOpenSuccesses >= this.successThreshold) {
          this.transition('CLOSED');
        }
      } else {
        this.transition('OPEN');
      }
      return;
    }

    if (this.state === 'CLOSED') {
      this.outcomes.push(succeeded);
      if (this.outcomes.length > this.windowSize) {
        this.outcomes.shift();
      }
      if (this.outcomes.length >= this.minCalls) {
        const failures = this.outcomes.filter((ok) => !ok).length;
        const rate = failures / this.outcomes.length;
        if (rate >= this.failureRateThreshold) {
          this.transition('OPEN');
        }
      }
    }
  }

  async execute(action, fallback) {
    const current = this.getState();

    if (current === 'OPEN') {
      const retryAfterMs = Math.max(
        0,
        Math.ceil(this.cooldownMs - (performance.now() - this.openedAt)),
      );
      if (fallback) return fallback(new CircuitOpenError(this.name, retryAfterMs));
      throw new CircuitOpenError(this.name, retryAfterMs);
    }

    if (current === 'HALF_OPEN') {
      if (this.halfOpenInFlight >= this.halfOpenMaxProbes) {
        if (fallback) return fallback(new CircuitOpenError(this.name, 50));
        throw new CircuitOpenError(this.name, 50);
      }
      this.halfOpenInFlight++;
    }

    try {
      const result = await action();
      this.recordOutcome(true);
      return result;
    } catch (err) {
      // Only count true dependency failures (not 404/400 business errors)
      if (this.isDependencyFailure(err)) {
        this.recordOutcome(false);
        if (fallback) return fallback(err);
      } else if (this.state === 'HALF_OPEN') {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
      throw err;
    }
  }
}

// --- Simulation: DocuFlow Redis Cache with PostgreSQL Fallback ---
let redisHealthy = true;
let redisCalls = 0;
let postgresFallbacks = 0;

async function readCountsFromRedis(workspaceId) {
  redisCalls++;
  await delay(5);
  if (!redisHealthy) {
    const err = new Error('ECONNREFUSED 127.0.0.1:56379');
    err.code = 'ECONNREFUSED';
    throw err;
  }
  return { workspaceId, total: 42, source: 'cache' };
}

async function readCountsFromPostgres(workspaceId) {
  postgresFallbacks++;
  await delay(12);
  return { workspaceId, total: 42, source: 'database' };
}

const redisBreaker = new CircuitBreaker({
  name: 'redis-counts',
  windowSize: 6,
  minCalls: 4,
  failureRateThreshold: 0.5,
  cooldownMs: 150,
  halfOpenMaxProbes: 1,
  successThreshold: 2,
  isDependencyFailure: (err) => err?.code === 'ECONNREFUSED' || err?.name === 'TimeoutError',
});

async function getWorkspaceCounts(workspaceId) {
  return redisBreaker.execute(
    () => readCountsFromRedis(workspaceId),
    () => readCountsFromPostgres(workspaceId),
  );
}

console.log('--- Phase 1: Redis healthy ---');
for (let i = 0; i < 3; i++) {
  const res = await getWorkspaceCounts('acme');
  console.log(`Req ${i + 1}: source=${res.source}, state=${redisBreaker.getState()}`);
}

console.log('\n--- Phase 2: Redis crashes (breaker should trip OPEN) ---');
redisHealthy = false;
for (let i = 0; i < 6; i++) {
  const res = await getWorkspaceCounts('acme');
  console.log(`Req ${i + 4}: source=${res.source}, state=${redisBreaker.getState()}`);
}
const callsAfterTrip = redisCalls;

console.log('\n--- Phase 3: While OPEN, zero calls hit Redis ---');
for (let i = 0; i < 5; i++) {
  await getWorkspaceCounts('acme');
}
console.log(`Extra Redis calls while OPEN: ${redisCalls - callsAfterTrip} (expected: 0)`);

console.log('\n--- Phase 4: Cooldown elapses while Redis is STILL down ---');
await delay(170);
const failedProbe = await getWorkspaceCounts('acme');
console.log(`Probe result: source=${failedProbe.source}, state=${redisBreaker.getState()}`);

console.log('\n--- Phase 5: Redis recovers, cooldown elapses, 2 probes close circuit ---');
redisHealthy = true;
await delay(170);
for (let i = 0; i < 3; i++) {
  const res = await getWorkspaceCounts('acme');
  console.log(`Recovery req ${i + 1}: source=${res.source}, state=${redisBreaker.getState()}`);
}

console.log(
  `\nSummary: redisCalls=${redisCalls}, postgresFallbacks=${postgresFallbacks}, finalState=${redisBreaker.getState()}`,
);
```
::::
Run the lab:

```bash
node circuit-breaker-lab.mjs
```

Expected output:

```text
--- Phase 1: Redis healthy ---
Req 1: source=cache, state=CLOSED
Req 2: source=cache, state=CLOSED
Req 3: source=cache, state=CLOSED

--- Phase 2: Redis crashes (breaker should trip OPEN) ---
Req 4: source=database, state=CLOSED
Req 5: source=database, state=CLOSED
[breaker:redis-counts] CLOSED -> OPEN
Req 6: source=database, state=OPEN
Req 7: source=database, state=OPEN
Req 8: source=database, state=OPEN
Req 9: source=database, state=OPEN

--- Phase 3: While OPEN, zero calls hit Redis ---
Extra Redis calls while OPEN: 0 (expected: 0)

--- Phase 4: Cooldown elapses while Redis is STILL down ---
[breaker:redis-counts] OPEN -> HALF_OPEN
[breaker:redis-counts] HALF_OPEN -> OPEN
Probe result: source=database, state=OPEN

--- Phase 5: Redis recovers, cooldown elapses, 2 probes close circuit ---
[breaker:redis-counts] OPEN -> HALF_OPEN
Recovery req 1: source=cache, state=HALF_OPEN
[breaker:redis-counts] HALF_OPEN -> CLOSED
Recovery req 2: source=cache, state=CLOSED
Recovery req 3: source=cache, state=CLOSED

Summary: redisCalls=10, postgresFallbacks=12, finalState=CLOSED
```

Notice the engineering details demonstrated here:
- Every single one of the 18 user requests returned valid workspace counts (`total: 42`), even across a complete Redis crash.
- Once 3 of the last 6 calls failed (50% threshold met on Request 6), the breaker tripped `OPEN` and prevented 9 unnecessary connection attempts against the dead Redis socket.
- Requiring `successThreshold: 2` in `HALF_OPEN` ensured a single fluke success could not reopen the floodgates prematurely.

## Common Mistakes and Production Failure Scenarios

1. **Tripping a circuit breaker on `4xx` validation or auth errors**: If an invalid client script sends 50 bad `404 Not Found` requests in a row and your breaker treats all non-2xx HTTP responses as failures, one buggy client trips the circuit breaker and takes the dependency offline for every other tenant! Always filter failures with `isDependencyFailure` (timeouts, network errors, `5xx`).
2. **Sharing one circuit breaker across unrelated endpoints or tenants**: If DocuFlow sends webhooks to 200 different customer URLs and uses a single global webhook circuit breaker, one customer's broken endpoint trips the breaker and halts webhook delivery for all 199 healthy customers. Scope circuit breakers **per dependency / per target host**.
3. **Forgetting to bound `HALF_OPEN` concurrency**: Allowing all concurrent requests through when the cooldown expires turns recovery into a stampede. Always gate `HALF_OPEN` with `halfOpenMaxProbes`.
4. **Adding circuit breakers without monitoring state transitions**: A silently `OPEN` circuit breaker means you are running degraded (e.g., hammering PostgreSQL without Redis) without knowing it. Emit a structured warning log and increment a Prometheus counter on every state transition (covered next in [Structured Logging, Request Correlation, Metrics, and Distributed Tracing](/lesson/logging-metrics-distributed-tracing)).
5. **Load shedding without `Retry-After` or prioritizing health probes**: If your load shedder rejects `/health/live`, your orchestrator will kill and restart the overloaded container—making the overload worse across the remaining containers!

## Exercises and Knowledge Checks

1. **Add bulkhead concurrency protection**: Write a `Semaphore` class in Node.js with `maxConcurrent` and `maxQueue` parameters. When `active < maxConcurrent`, execute immediately; when queued entries `< maxQueue`, wait for a slot; otherwise throw `BulkheadRejectedError` immediately. Verify with 20 concurrent calls and `maxConcurrent = 3, maxQueue = 4` that exactly 13 calls fail fast.
2. **Per-host webhook isolation**: Explain why DocuFlow's webhook delivery worker (which you will build in Module 10) needs a `Map<string, CircuitBreaker>` keyed by target origin (hostname + port), plus an upper bound on map size (LRU eviction) to prevent unbounded memory growth.
3. **Failure-rate threshold analysis**: In `circuit-breaker-lab.mjs`, why does `CircuitBreaker` require `minCalls: 4` in addition to `failureRateThreshold: 0.5`? What happens at 3:00 AM if `minCalls` is set to `1` and a single packet drops?
4. **Degradation matrix**: Suppose DocuFlow adds an optional "AI document summary" call to an external LLM API during document ingestion. Design its timeout, bulkhead concurrency, circuit breaker parameters, and graceful degradation behavior so an LLM outage never prevents documents from reaching `INDEXED` for full-text search.

## References and Further Reading

- [Google SRE Book: Handling Overload](https://sre.google/sre-book/handling-overload/)
- [Martin Fowler: Circuit Breaker Pattern](https://martinfowler.com/bliki/CircuitBreaker.html)
- [AWS Builders' Library: Using Load Shedding to Avoid Overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)
- [Node.js Documentation: `perf_hooks.monitorEventLoopDelay()`](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions)
