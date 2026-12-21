## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop), [Structured Logging, Request Correlation, Metrics, and Distributed Tracing](/lesson/logging-metrics-distributed-tracing), and [DocuFlow Milestone 8B: OpenAPI Contract and End-to-End Intake Verification](/lesson/docuflow-openapi-integration-journey).

By the end of this lesson, you will be able to:

1. Distinguish **latency**, **throughput**, and **saturation**, and apply **Little's Law** ($L = \lambda \cdot W$) to predict queuing collapse.
2. Explain why arithmetic **mean latency** hides user pain and interpret **p50, p95, p99, and p99.9** percentiles accurately.
3. Diagnose and avoid **coordinated omission** in load-testing tools so benchmarks reflect real user arrival rates.
4. Capture and interpret Node.js V8 CPU profiles (`--cpu-prof`), heap snapshots, and PostgreSQL query plans to pinpoint bottlenecks objectively rather than guessing.
5. Build a concurrent Node.js load-benchmark script that computes accurate latency percentiles and demonstrates queuing blow-up under saturation.

---

## The Engineering Problem: Guessing About Performance Always Fails

A newly launched backend handles 5 requests/second cleanly in development with an average response time of 18 milliseconds. On launch day, traffic climbs to 120 requests/second. Suddenly dashboards report "average latency: 140ms"—which looks acceptable—yet half of your customers complain the page freezes for 6 seconds and mobile requests are timing out.

Why did "18ms on localhost" collapse under 120 req/s, and why did average latency lie about how bad it felt? Because **performance is governed by queuing theory, tail distributions, and specific saturated resources** (CPU cores, event-loop ticks, PostgreSQL connections, or disk IOPS)—never by single-user intuition.

---

## Latency, Throughput, Saturation, and Little's Law

Three distinct metrics govern every server component:

- **Latency ($W$)**: How long a single request takes from the moment it arrives until its response finishes (measured in milliseconds).
- **Throughput ($\lambda$)**: How many requests the system completes per unit of time (measured in requests/second, or RPS).
- **Concurrency ($L$)**: The average number of requests simultaneously in-flight inside the system (actively executing *plus* waiting in queues).
- **Saturation**: The fraction of a finite resource's capacity currently busy (e.g., 10/10 PostgreSQL pool connections checked out, or 98% single-core Node.js event-loop utilization).

These quantities are linked by one of the most universal laws in computer science, **Little's Law**:

$$L = \lambda \cdot W$$

Suppose your Node.js service has a PostgreSQL connection pool of size $10$, and each request holds a connection for $W = 0.05\text{ s}$ (50 ms). The absolute theoretical maximum throughput before connections saturate is:

$$\lambda_{\max} = \frac{L_{\max}}{W} = \frac{10}{0.05\text{ s}} = 200\text{ req/s}$$

Now watch what happens as arrival rate $\lambda$ approaches $200\text{ req/s}$: because real traffic arrives randomly (often modeled as a Poisson process) rather than like clockwork, queuing theory shows wait time grows nonlinearly as utilization $\rho = \lambda / \lambda_{\max}$ approaches 1:

$$W_{\text{queue}} \propto \frac{\rho}{1 - \rho}$$

```mermaid
flowchart LR
    Arrivals["Incoming Requests (lambda req/s)"] --> Queue["Wait Queue (Pool / Event Loop / Socket Backlog)"]
    Queue -->|"Utilization < 70%"| Fast["Low queue wait (Latency ~ Service Time)"]
    Queue -->|"Utilization 85% -> 99%"| Knee["The Knee of the Curve (Latency explodes nonlinearly)"]
    Knee -->|"Utilization >= 100%"| Collapse["Unbounded queue growth -> Timeouts & OOM"]
```

At 50% utilization, $\frac{0.5}{0.5} = 1\times$ base delay. At 80%, $4\times$. At 95%, $19\times$. At 99%, **$99\times$**. That sharp inflection point is called **the knee of the curve**: latency stays flat for a long time while throughput climbs, then shoots nearly straight up right before throughput hits a flat ceiling (or actually *drops* due to garbage-collection thrashing and retry storms).

---

## Why Mean Latency Lies: p50, p95, p99, and Tail Amplification

Response times on real backends are **never bell-shaped (normal) distributions**. They are heavily right-skewed and multimodal:
- Fast path (Redis cache hit): 2 ms
- Normal path (PostgreSQL index scan): 15 ms
- Slow path (V8 major GC pause, cache miss + cold disk page, or DB lock wait): 900 ms

Suppose 99 requests finish in 10 ms and 1 request takes 1,000 ms:
- **Mean (average)**: $(99 \times 10 + 1000) / 100 = 19.9\text{ ms}$ (looks totally healthy!).
- **p50 (median)**: 10 ms (half of requests are faster than 10 ms).
- **p99**: 1,000 ms (the slowest 1% of requests take a full second!).

Why should you care deeply about p99 if "only 1% of requests" are slow? **Tail amplification (fan-out math)**. If loading a DocuFlow dashboard issues 10 parallel API calls (user profile, workspace metadata, document list, counts, unread alerts, etc.), and each call has an independent 1% chance of hitting the p99 slow tail, the probability that the user experiences *at least one* slow call on that single page load is:

$$P(\text{at least one slow call}) = 1 - (1 - 0.01)^{10} = 1 - 0.904 = 9.6\%$$

Nearly **1 in 10 page loads** feels sluggish! In microservice architectures where one user click fans out to 50 internal RPCs, a 1% tail slowness affects $1 - 0.99^{50} = 39.5\%$ of all users. Always track **p50, p95, p99, and p99.9** (and never average percentiles across instances—aggregate raw histograms instead).

---

## Coordinated Omission: The Benchmark Bug That Hides Stalls

Imagine you write a naive load test with 10 concurrent worker loops:

```js
// Closed-loop (prone to coordinated omission!)
while (Date.now() < endTime) {
  const start = performance.now();
  await fetch(url);
  latencies.push(performance.now() - start);
}
```

Now suppose the server freezes completely for **5 full seconds** due to a synchronous CPU task or a database checkpoint stall. What does the closed-loop worker record?
- The 10 in-flight requests each record `5,000 ms`.
- **Zero new requests are sent during those 5 seconds**, because every worker is blocked waiting for `await fetch(url)`!
- During the other 55 seconds of a 60-second run, the 10 workers send 50,000 fast 2ms requests.
- Out of 50,010 samples, only 10 were slow (0.02%), so **p99 reports 2 ms** even though the server was completely dead for 8.3% of the entire test!

This measurement fallacy—coined **coordinated omission** by Gil Tene—happens because the load generator politely pauses sending new requests whenever the server stalls. Real human users do *not* politely stop clicking when your server freezes; they keep arriving at rate $\lambda$, piling up behind the stall and experiencing the full wait time.

**The fix**: Distinguish **closed-loop** tests (fixed concurrency $N$, good for finding maximum saturation throughput) from **open-loop (constant arrival rate)** tests, which schedule requests on a fixed clock (e.g., every 10 ms for 100 RPS) regardless of whether previous requests finished, and measure latency from the **scheduled arrival time**, not the moment a worker finally got around to sending the socket write.

---

## Profiling Before Optimizing: CPU, Heap, Event Loop, and SQL

Never optimize code by intuition. Always collect empirical evidence across the four backend bottleneck domains:

### 1. Node.js V8 CPU Profiling (`--cpu-prof`)
Node.js 24 ships with a built-in sampling profiler that records stack traces every ~1 millisecond with negligible overhead:

```bash
node --cpu-prof --cpu-prof-dir=./profiles dist/main.js
```

When the process exits (on `SIGTERM`/`SIGINT`), it writes a `CPU.*.cpuprofile` file. Open it in Chrome DevTools (**Performance** or **JavaScript Profiler** tab) or `speedscope.app` to inspect the **flamegraph**:
- **Wide flat plateaus** at the top of the flamegraph show exact functions burning synchronous CPU on the V8 main thread (e.g., `JSON.stringify` on huge objects, regex backtracking, un-offloaded `scryptSync` or PDF parsing).

### 2. Event-Loop Lag Monitoring (`monitorEventLoopDelay`)
Even if overall machine CPU is only 25% (on a 4-core server), a single Node.js process is completely saturated at 100% of *one* core. Node's `node:perf_hooks` exposes `monitorEventLoopDelay({ resolution: 20 })`, which measures how long timers wait past their scheduled firing time. Healthy APIs show p99 event-loop lag `< 10 ms`; lag climbing above `50–200 ms` proves the JS main thread is blocked by synchronous work or heavy GC pauses.

### 3. Heap Snapshots and Memory-Leak Hunting
A classic Node.js production failure is a slow memory leak (unbounded `Map` caches without eviction, forgotten SSE `req.on('close')` listeners, or global arrays accumulating metrics). To isolate a leak:
1. Run `node --heapsnapshot-signal=SIGUSR2 dist/main.js` (or trigger `v8.writeHeapSnapshot()`).
2. Capture **Snapshot 1** after warm-up, run 10,000 requests, trigger GC, and capture **Snapshot 2** (and **Snapshot 3** after another 10,000 requests).
3. Load all three into Chrome DevTools **Memory -> Comparison** view, filtering for objects allocated between Snapshot 1 and 2 that are *still retained* in Snapshot 3 (**three-snapshot technique**). Inspect the **Retainers** tree to find the exact closure or Map holding them alive.

### 4. Database Query Profiling
When Node.js CPU and event-loop lag are both low yet request latency is high, the server is waiting on I/O—most commonly PostgreSQL. Enable `pg_stat_statements` to rank queries by `total_exec_time` and `mean_exec_time`, then run `EXPLAIN (ANALYZE, BUFFERS)` on the top offenders (as practiced in [Query Execution, Cost Estimation, and EXPLAIN ANALYZE](/lesson/query-execution-explain-plans)).

---

## Executable Local Experiment: Percentiles, Little's Law, and Saturation Knee

Let's run a self-contained Node.js 24 benchmark against a local HTTP server with a simulated 4-slot database connection pool (`DB_POOL_SIZE = 4`, each query takes ~20 ms, plus a 2% slow tail of 180 ms). By Little's Law, the server's pool ceiling is roughly $4 / 0.023 \approx 170\text{ RPS}$. We run an open-loop load generator at three arrival rates—60 RPS (healthy), 140 RPS (approaching the knee), and 210 RPS (saturated)—and observe how mean vs p95/p99 and queue depth behave!

**Filename**: `perf-percentiles-lab.mjs`
**Dependencies**: Node.js 24 built-ins only (`node:http`, `node:perf_hooks`)
**Run command**: `node perf-percentiles-lab.mjs`

**Build `performance-profiling-load-testing-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · perf-percentiles-lab.mjs.** Add this immediately after the preceding part in `performance-profiling-load-testing-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-performance-profiling-load-testing-0137
// perf-percentiles-lab.mjs
import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

// --- 1. Simulated Bounded Connection Pool (size = 4) ---
class SemaphorePool {
  constructor(maxConnections) {
    this.max = maxConnections;
    this.inUse = 0;
    this.waitQueue = [];
    this.maxQueueObserved = 0;
  }

```

**Check this part.** import http from 'node:http'; import { monitorEventLoopDelay, performance } from 'node:perf_hooks'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-performance-profiling-load-testing-0137-practice-1" type="testing-challenge" title="Verify the failure boundary in performance-profiling-load-testing-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `performance-profiling-load-testing-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · async withConnection(fn) {.** Add this immediately after the preceding part in `performance-profiling-load-testing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-performance-profiling-load-testing-0137
  async withConnection(fn) {
    if (this.inUse >= this.max) {
      await new Promise((resolve) => {
        this.waitQueue.push(resolve);
        if (this.waitQueue.length > this.maxQueueObserved) {
          this.maxQueueObserved = this.waitQueue.length;
        }
      });
    }
    this.inUse++;
    try {
      return await fn();
    } finally {
      this.inUse--;
      const next = this.waitQueue.shift();
      if (next) next();
    }
  }
}

const pool = new SemaphorePool(4);
let reqCounter = 0;

const server = http.createServer(async (req, res) => {
  const id = ++reqCounter;
  const queryMs = id % 50 === 0 ? 180 : 20; // 2% slow-tail queries (180ms), 98% fast (20ms)

```

**Check this part.** async withConnection(fn) { if (this.inUse >= this.max) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · const waitStart = performance.now();.** Add this immediately after the preceding part in `performance-profiling-load-testing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-performance-profiling-load-testing-0137
  const waitStart = performance.now();
  await pool.withConnection(async () => {
    const poolWaitMs = performance.now() - waitStart;
    await new Promise((r) => setTimeout(r, queryMs));
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Pool-Wait-Ms': poolWaitMs.toFixed(1),
    });
    res.end(JSON.stringify({ ok: true }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const targetUrl = `http://127.0.0.1:${port}/query`;

// --- 2. Percentile Calculator ---
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

// --- 3. Open-Loop Constant-Arrival-Rate Load Generator (avoids coordinated omission) ---
async function runOpenLoopStage(targetRps, durationMs = 2000) {
  pool.maxQueueObserved = 0;
  const elMonitor = monitorEventLoopDelay({ resolution: 10 });
  elMonitor.enable();

```

**Check this part.** const waitStart = performance.now(); await pool.withConnection(async () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-performance-profiling-load-testing-0137-practice-2" type="testing-challenge" title="Verify the failure boundary in performance-profiling-load-testing-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `performance-profiling-load-testing-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · const totalRequests = Math.floor((targetRps * durationMs) / 1000);.** Add this immediately after the preceding part in `performance-profiling-load-testing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-performance-profiling-load-testing-0137
  const totalRequests = Math.floor((targetRps * durationMs) / 1000);
  const intervalMs = 1000 / targetRps;
  const startTime = performance.now();
  const latencies = [];
  const poolWaits = [];
  const tasks = [];

  for (let i = 0; i < totalRequests; i++) {
    const scheduledAt = startTime + i * intervalMs;
    const delay = scheduledAt - performance.now();
    if (delay > 1) {
      await new Promise((r) => setTimeout(r, delay));
    }

    // Measure latency from scheduledAt (captures queuing / coordinated omission honestly)
    const task = fetch(targetUrl)
      .then(async (res) => {
        const pw = Number(res.headers.get('x-pool-wait-ms') ?? 0);
        await res.text();
        latencies.push(performance.now() - scheduledAt);
        poolWaits.push(pw);
      })
      .catch(() => {});
    tasks.push(task);
  }

  await Promise.all(tasks);
  elMonitor.disable();

```

**Check this part.** const totalRequests = Math.floor((targetRps * durationMs) / 1000); const intervalMs = 1000 / targetRps; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · latencies.sort((a, b) => a - b);.** Add this immediately after the preceding part in `performance-profiling-load-testing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-performance-profiling-load-testing-0137
  latencies.sort((a, b) => a - b);
  const mean = latencies.reduce((s, v) => s + v, 0) / latencies.length;
  const meanWait = poolWaits.reduce((s, v) => s + v, 0) / poolWaits.length;

  console.log(
    `Target ${String(targetRps).padStart(3)} RPS | ` +
      `mean=${mean.toFixed(1).padStart(6)}ms | ` +
      `p50=${percentile(latencies, 50).toFixed(1).padStart(6)}ms | ` +
      `p95=${percentile(latencies, 95).toFixed(1).padStart(6)}ms | ` +
      `p99=${percentile(latencies, 99).toFixed(1).padStart(6)}ms | ` +
      `avgPoolWait=${meanWait.toFixed(1).padStart(5)}ms | ` +
      `maxQueue=${String(pool.maxQueueObserved).padStart(3)} | ` +
      `elLagP99=${(elMonitor.percentile(99) / 1e6).toFixed(1)}ms`,
  );
}

console.log('Simulated server: 4 DB pool connections, 98% 20ms queries, 2% 180ms slow-tail queries');
console.log('Theoretical pool saturation ceiling: ~170 RPS\n');

for (const rps of [60, 140, 210]) {
  await runOpenLoopStage(rps, 2000);
}

server.close();
```

**Check this part.** latencies.sort((a, b) => a - b); const mean = latencies.reduce((s, v) => s + v, 0) / latencies.length; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-performance-profiling-load-testing-0137" file="performance-profiling-load-testing-lab.mjs" title="Complete performance-profiling-load-testing-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// perf-percentiles-lab.mjs
import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

// --- 1. Simulated Bounded Connection Pool (size = 4) ---
class SemaphorePool {
  constructor(maxConnections) {
    this.max = maxConnections;
    this.inUse = 0;
    this.waitQueue = [];
    this.maxQueueObserved = 0;
  }

  async withConnection(fn) {
    if (this.inUse >= this.max) {
      await new Promise((resolve) => {
        this.waitQueue.push(resolve);
        if (this.waitQueue.length > this.maxQueueObserved) {
          this.maxQueueObserved = this.waitQueue.length;
        }
      });
    }
    this.inUse++;
    try {
      return await fn();
    } finally {
      this.inUse--;
      const next = this.waitQueue.shift();
      if (next) next();
    }
  }
}

const pool = new SemaphorePool(4);
let reqCounter = 0;

const server = http.createServer(async (req, res) => {
  const id = ++reqCounter;
  const queryMs = id % 50 === 0 ? 180 : 20; // 2% slow-tail queries (180ms), 98% fast (20ms)

  const waitStart = performance.now();
  await pool.withConnection(async () => {
    const poolWaitMs = performance.now() - waitStart;
    await new Promise((r) => setTimeout(r, queryMs));
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Pool-Wait-Ms': poolWaitMs.toFixed(1),
    });
    res.end(JSON.stringify({ ok: true }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const targetUrl = `http://127.0.0.1:${port}/query`;

// --- 2. Percentile Calculator ---
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

// --- 3. Open-Loop Constant-Arrival-Rate Load Generator (avoids coordinated omission) ---
async function runOpenLoopStage(targetRps, durationMs = 2000) {
  pool.maxQueueObserved = 0;
  const elMonitor = monitorEventLoopDelay({ resolution: 10 });
  elMonitor.enable();

  const totalRequests = Math.floor((targetRps * durationMs) / 1000);
  const intervalMs = 1000 / targetRps;
  const startTime = performance.now();
  const latencies = [];
  const poolWaits = [];
  const tasks = [];

  for (let i = 0; i < totalRequests; i++) {
    const scheduledAt = startTime + i * intervalMs;
    const delay = scheduledAt - performance.now();
    if (delay > 1) {
      await new Promise((r) => setTimeout(r, delay));
    }

    // Measure latency from scheduledAt (captures queuing / coordinated omission honestly)
    const task = fetch(targetUrl)
      .then(async (res) => {
        const pw = Number(res.headers.get('x-pool-wait-ms') ?? 0);
        await res.text();
        latencies.push(performance.now() - scheduledAt);
        poolWaits.push(pw);
      })
      .catch(() => {});
    tasks.push(task);
  }

  await Promise.all(tasks);
  elMonitor.disable();

  latencies.sort((a, b) => a - b);
  const mean = latencies.reduce((s, v) => s + v, 0) / latencies.length;
  const meanWait = poolWaits.reduce((s, v) => s + v, 0) / poolWaits.length;

  console.log(
    `Target ${String(targetRps).padStart(3)} RPS | ` +
      `mean=${mean.toFixed(1).padStart(6)}ms | ` +
      `p50=${percentile(latencies, 50).toFixed(1).padStart(6)}ms | ` +
      `p95=${percentile(latencies, 95).toFixed(1).padStart(6)}ms | ` +
      `p99=${percentile(latencies, 99).toFixed(1).padStart(6)}ms | ` +
      `avgPoolWait=${meanWait.toFixed(1).padStart(5)}ms | ` +
      `maxQueue=${String(pool.maxQueueObserved).padStart(3)} | ` +
      `elLagP99=${(elMonitor.percentile(99) / 1e6).toFixed(1)}ms`,
  );
}

console.log('Simulated server: 4 DB pool connections, 98% 20ms queries, 2% 180ms slow-tail queries');
console.log('Theoretical pool saturation ceiling: ~170 RPS\n');

for (const rps of [60, 140, 210]) {
  await runOpenLoopStage(rps, 2000);
}

server.close();
```
::::
**Expected output** (exact numbers vary slightly by machine timer jitter):

```text
Simulated server: 4 DB pool connections, 98% 20ms queries, 2% 180ms slow-tail queries
Theoretical pool saturation ceiling: ~170 RPS

Target  60 RPS | mean=  26.4ms | p50=  22.1ms | p95=  25.8ms | p99= 183.4ms | avgPoolWait=  1.2ms | maxQueue=  2 | elLagP99=11.4ms
Target 140 RPS | mean=  43.8ms | p50=  24.3ms | p95= 148.2ms | p99= 214.9ms | avgPoolWait= 18.6ms | maxQueue= 16 | elLagP99=11.8ms
Target 210 RPS | mean= 295.1ms | p50= 289.0ms | p95= 562.4ms | p99= 641.8ms | avgPoolWait=268.3ms | maxQueue= 94 | elLagP99=12.1ms
```

Study what those three lines prove:
1. At **60 RPS**, mean is 26 ms and p50 is 22 ms—yet **p99 immediately exposes the 180 ms slow tail** that mean hid completely.
2. At **140 RPS** (~82% utilization), p50 is still 24 ms, while p95 shoots up 6x to ~148 ms as requests queue behind the occasional 180 ms query.
3. At **210 RPS** (past the ~170 RPS ceiling), `elLagP99` stays tiny (~12 ms)—proving the **Node.js event loop is NOT the bottleneck**—while `avgPoolWait` explodes to ~268 ms and `maxQueue` climbs relentlessly. Without measuring pool wait vs event-loop lag separately, an engineer might waste a week trying to optimize JavaScript code when the real fix was query optimization or pool sizing!

---

## Common Mistakes and Production Failure Scenarios

1. **Benchmarking against an empty database**: Testing `/search` or `/documents` with 10 rows in PostgreSQL fits the entire table inside one 8 KB memory page and shows 1 ms latencies. Always seed realistic production data volume (e.g., 50,000+ documents across multiple workspaces) before measuring.
2. **Ignoring warm-up phases**: V8's TurboFan JIT compiler, TCP connection pools, and PostgreSQL's shared buffer cache start cold. Discarding the first 10–30 seconds of warm-up avoids confusing cold-start spikes with steady-state latency.
3. **Averaging percentiles across servers**: The average of Instance A's p99 (50 ms) and Instance B's p99 (500 ms) is *not* the fleet's p99 (275 ms). Percentiles are non-additive; always merge histogram buckets (such as Prometheus `histogram_quantile` or HDR Histograms).
4. **Load generator bottlenecking itself**: Running a heavy load generator on the same CPU-starved container as the API server—or running out of ephemeral client TCP ports (`TIME_WAIT`) by forgetting HTTP keep-alive—measures your load tester instead of your backend.

---

## Exercises and Knowledge Checks

1. **CPU-Bound Saturation Contrast**: Modify `perf-percentiles-lab.mjs` so that instead of `setTimeout(r, queryMs)`, each request executes a 15 ms synchronous busy loop (`const end = performance.now() + 15; while (performance.now() < end) {}`). Re-run at 60 RPS and observe what happens to `elLagP99` versus `avgPoolWait`.
2. **Little's Law Capacity Calculation**: An endpoint has a p50 service time of 40 ms and runs on an API fleet with a total PostgreSQL connection budget of 60 connections. What is the hard theoretical ceiling in RPS, and what safe operating target (at 70% utilization) should you alert on?
3. **V8 CPU Profile**: Run `node --cpu-prof perf-percentiles-lab.mjs` with the synchronous busy loop from Exercise 1, verify a `CPU.*.cpuprofile` file is produced, and inspect its top self-time entries.

---

## References and Further Reading

- [Node.js Diagnostics & Profiling Guide](https://nodejs.org/en/learn/diagnostics)
- [Node.js `node:perf_hooks` (`monitorEventLoopDelay`)](https://nodejs.org/api/perf_hooks.html)
- [Gil Tene: How NOT to Measure Latency (Coordinated Omission)](https://www.youtube.com/watch?v=lJ8ydIuPFeU)
- [Brendan Gregg: Systems Performance (USE Method)](https://www.brendangregg.com/usemethod.html)
