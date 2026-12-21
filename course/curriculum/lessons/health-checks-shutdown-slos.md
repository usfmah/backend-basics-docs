## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed:

- [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io) (OS process lifecycle basics)
- [Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers) (upstream health-based routing)
- [Structured Logging, Request Correlation, Metrics, and Distributed Tracing](/lesson/logging-metrics-distributed-tracing) (RED metrics and latency histograms)

By the end of this lesson, you will be able to:

1. Distinguish **Liveness** (`/health/live`) from **Readiness** (`/health/ready`) probes and explain why querying PostgreSQL inside a liveness probe triggers catastrophic fleet-wide restart storms.
2. Trace the exact POSIX `SIGTERM` and `SIGINT` **graceful shutdown sequence** for a backend combining HTTP servers, background workers, PostgreSQL pools, and Redis clients.
3. Explain why container orchestrators (Docker, Kubernetes, systemd) send `SIGTERM`, wait a bounded grace period, and then send an uncatchable `SIGKILL`.
4. Define and calculate **SLIs** (Service Level Indicators), **SLOs** (Service Level Objectives), **SLAs** (Service Level Agreements), and **Error Budgets** using concrete DocuFlow numbers.

## The Motivating Problem: Two Classic Production Self-Inflicted Outages

Consider two incidents that happen routinely in teams that skip operational design:

### Incident A: The Restart Storm

A team exposes a single endpoint `GET /health` that runs `SELECT 1` against PostgreSQL. They point their container orchestrator's **liveness check** (restart policy) at `/health`. One afternoon, PostgreSQL performs a 15-second primary failover. During those 15 seconds, `SELECT 1` fails across all 8 DocuFlow API containers. The orchestrator concludes all 8 API processes are "dead" and kills and restarts every single one simultaneously. When PostgreSQL finishes failing over 5 seconds later, all 8 API containers are still cold-booting, slamming the freshly promoted database with 8 simultaneous connection storms and startup migrations. A 15-second database blip became a 4-minute total outage.

### Incident B: The Rolling Deploy Error Spike

Every time the team deploys a new version of DocuFlow, users see a burst of `502 Bad Gateway` errors and partially processed PDF jobs. Why? When the orchestrator sends `SIGTERM` to stop the old container, the Node.js process either exits immediately (`process.exit(0)`)—severing 30 active HTTP sockets mid-response and aborting a background worker halfway through extracting a PDF—or ignores `SIGTERM` completely until 30 seconds later when the OS kernel sends `SIGKILL` and terminates the process violently.

Both incidents have clean, deterministic solutions grounded in first principles: **separate liveness from readiness**, and **drain state cleanly on `SIGTERM`**.

## Liveness vs. Readiness Probes

An orchestrator or load balancer asks two completely different questions about your backend process. Conflating them into one `/health` endpoint is a classic architectural bug.

| Probe Type | Endpoint | Question Being Asked | What It Should Check | Action Taken on Failure |
| :--- | :--- | :--- | :--- | :--- |
| **Liveness Probe** | `GET /health/live` | *"Is this Node.js process alive and able to execute the event loop, or is it wedged/deadlocked?"* | **Zero external dependencies.** Only verify the process can answer HTTP and is not deadlocked. | **Kill and restart the container.** |
| **Readiness Probe** | `GET /health/ready` | *"Is this instance ready to accept live user traffic right now?"* | Verify critical dependencies (**PostgreSQL** via bounded-timeout `SELECT 1`), startup migrations finished, and the server is **not shutting down**. | **Remove instance from load balancer rotation** (do NOT kill/restart it). |

> **What about Startup Probes?** Some platforms (like Kubernetes) also support a **Startup Probe** for slow-booting apps so the liveness check does not kill a container before it finishes initializing. In Node.js/NestJS services that boot in 1–2 seconds, `/health/live` and `/health/ready` are usually sufficient.

### Why Non-Critical Dependencies Do Not Belong in `/health/ready`

Look back at [Circuit Breakers, Bulkheads, Load Shedding, and Graceful Degradation](/lesson/circuit-breakers-graceful-degradation). DocuFlow's Redis cache is **fail-open**: when Redis goes down, DocuFlow degrades gracefully and serves `/counts` directly from PostgreSQL.

What happens if you put a Redis ping inside `/health/ready` and fail readiness when Redis is unreachable? Every single DocuFlow API instance reports `503 Not Ready`, the load balancer removes **every** instance from rotation, and your entire API goes dark—completely undoing all your fail-open engineering!

**Rule for `/health/ready`:**
- **Include** hard dependencies without which the instance cannot serve core traffic (PostgreSQL, shutdown flag `isShuttingDown === false`).
- **Exclude** fail-open optional dependencies (Redis cache, outbound webhook targets). Report Redis status as informational metadata (e.g., `cache: "degraded"`) while still returning `200 OK`, and monitor Redis outages via Prometheus metrics and alerts instead.
- **Bound the probe timeout** (e.g., `1500 ms`–`2000 ms`): a readiness probe that hangs for 60 seconds defeats rapid load-balancer failover.

## POSIX Signals and the Graceful Shutdown Sequence

On Linux and macOS, the operating system communicates lifecycle events to running processes using **POSIX signals**:

- **`SIGINT` (Signal 2)**: Sent when a developer presses `Ctrl+C` in a local terminal.
- **`SIGTERM` (Signal 15)**: The standard polite termination request sent by `docker stop`, Kubernetes pod eviction, or `systemctl stop`. Your process can catch `SIGTERM`, finish active work cleanly, and exit with status code `0`.
- **`SIGKILL` (Signal 9)**: Uncatchable kernel termination. If your process does not exit within the orchestrator's termination grace period (commonly 10 seconds in Docker, 30 seconds in Kubernetes), the kernel sends `SIGKILL` and destroys the process immediately—no `finally` blocks run, no TCP `FIN` packets are flushed, and no database connections close cleanly.

### The Exact Ordered Shutdown Sequence

Closing resources in the **wrong order** causes avoidable errors during deploys. For example, if you call `db.end()` *before* closing the HTTP server and stopping background workers, in-flight HTTP requests and worker ticks immediately crash with `Cannot use a pool after calling end on the pool`!

```mermaid
sequenceDiagram
    participant ORCH as Orchestrator / Load Balancer
    participant API as DocuFlow Process
    participant HTTP as HTTP Server (Sockets)
    participant WRK as Ingestion Worker
    participant DB as PostgreSQL Pool & Redis

    ORCH->>API: Send SIGTERM
    API->>API: 1. Flip isShuttingDown = true (/health/ready -> 503)
    ORCH->>API: GET /health/ready -> 503 (stops routing new traffic)
    API->>HTTP: 2. server.close() (stop accepting new connections, drain in-flight HTTP)
    API->>WRK: 3. Stop polling timer & await active job tick completion
    HTTP-->>API: All in-flight HTTP responses sent
    WRK-->>API: Active worker tick finished cleanly
    API->>DB: 4. Close PostgreSQL Pool (pool.end()) & Redis (redis.quit())
    DB-->>API: Connections closed cleanly
    API-->>ORCH: 5. Exit process cleanly (code 0)
```

Study each of the five phases:

1. **Mark Not Ready (`isShuttingDown = true`)**: Immediately return `503 Service Unavailable` from `/health/ready` so the load balancer stops sending new requests to this instance. Note: in Kubernetes and cloud load balancers, endpoint removal is asynchronous and can take 1–5 seconds, so many production deployments wait briefly or keep accepting connections for a short pre-stop window before closing the listening socket.
2. **Stop Accepting New HTTP Requests & Drain In-Flight Requests**: Calling `server.close()` stops accepting new TCP connections while allowing every currently executing HTTP request to finish sending its response. For HTTP/1.1 keep-alive connections that sit idle with no active request, `server.closeIdleConnections()` (built into Node.js 18.2+ / 24) closes idle sockets immediately so shutdown does not stall waiting for a 60-second `keepAliveTimeout`.
3. **Stop Background Workers Cleanly**: Clear any `setInterval`/`setTimeout` polling loops so no *new* job leases are claimed, and `await` the promise of any currently executing PDF extraction tick (bounded by a shutdown timeout) so the job reaches a clean terminal or retryable DB state instead of sitting orphaned until `lease_expires_at` expires.
4. **Close External Connection Pools Last**: Only after both HTTP handlers and background workers are completely idle do you call `await db.end()` and `await redis.quit()`. This guarantees no active query ever hits a closed pool and PostgreSQL cleanly releases server-side backend processes without logging `unexpected EOF on client connection`.
5. **Force-Exit Failsafe Timer**: Always register an `.unref()` failsafe timer (e.g., `setTimeout(() => process.exit(1), 25_000).unref()`) so a leaked socket or stuck third-party handle can never hang shutdown forever past the orchestrator's grace period.

## Runnable Experiment: Proving Graceful Drain Under Load on `SIGTERM`

Let's verify this shutdown sequence directly in Node.js 24. This standalone script spawns a mini HTTP server with `/health/live`, `/health/ready`, and a slow `/process` endpoint plus a simulated background worker tick. While requests and a worker tick are actively in flight, it triggers graceful shutdown and proves that:

- `/health/ready` immediately flips to `503`
- All in-flight HTTP requests complete with `200 OK`
- The active worker tick finishes cleanly
- The simulated DB pool closes **after** HTTP and worker draining complete

Save as `graceful-shutdown-lab.mjs` (uses **Node.js 24 built-ins only**):

**Build `graceful-shutdown-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · graceful-shutdown-lab.mjs.** Add this immediately after the preceding part in `graceful-shutdown-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-health-checks-shutdown-slos-0103
// graceful-shutdown-lab.mjs
// Run with: node graceful-shutdown-lab.mjs
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

class FakeDbPool {
  constructor() {
    this.closed = false;
    this.queriesCompleted = 0;
  }

  async query(sql, latencyMs = 20) {
    if (this.closed) {
      throw new Error(`Query failed: pool already closed (${sql})`);
    }
    await delay(latencyMs);
    this.queriesCompleted++;
    return { rows: [{ ok: 1 }] };
  }

  async end() {
    this.closed = true;
    console.log('[shutdown] 4. PostgreSQL pool closed cleanly');
  }
}

```

**Check this part.** graceful-shutdown-lab.mjs Run with: node graceful-shutdown-lab.mjs Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-health-checks-shutdown-slos-0103-practice-1" type="testing-challenge" title="Verify the failure boundary in graceful-shutdown-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `graceful-shutdown-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · class FakeWorker {.** Add this immediately after the preceding part in `graceful-shutdown-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-health-checks-shutdown-slos-0103
class FakeWorker {
  constructor(db) {
    this.db = db;
    this.stopped = false;
    this.activeTick = null;
    this.timer = null;
  }

  start() {
    this.timer = setInterval(() => {
      if (this.stopped || this.activeTick) return;
      this.activeTick = this.runTick().finally(() => {
        this.activeTick = null;
      });
    }, 60);
  }

  async runTick() {
    console.log('[worker] Claimed job tick');
    await this.db.query('UPDATE documents SET status = INDEXED', 140);
    console.log('[worker] Finished job tick cleanly');
  }

```

**Check this part.** this.timer = setInterval(() => { if (this.stopped || this.activeTick) return; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · async shutdown() {.** Add this immediately after the preceding part in `graceful-shutdown-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-health-checks-shutdown-slos-0103
  async shutdown() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.activeTick) {
      console.log('[shutdown] 3. Waiting for active worker tick to finish...');
      await this.activeTick;
    }
    console.log('[shutdown] 3. Background worker stopped cleanly');
  }
}

const db = new FakeDbPool();
const worker = new FakeWorker(db);
let isShuttingDown = false;

const server = http.createServer(async (req, res) => {
  if (req.url === '/health/live') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'live' }));
    return;
  }

```

**Check this part.** if (this.timer) clearInterval(this.timer); console.log('[shutdown] 3. Waiting for active worker tick to finish...'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · if (req.url === '/health/ready') {.** Add this immediately after the preceding part in `graceful-shutdown-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-health-checks-shutdown-slos-0103
  if (req.url === '/health/ready') {
    if (isShuttingDown) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'shutting_down' }));
      return;
    }
    try {
      await db.query('SELECT 1', 10);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ready' }));
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'unhealthy' }));
    }
    return;
  }

  if (req.url === '/process') {
    await db.query('INSERT INTO documents ...', 180);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ saved: true }));
    return;
  }

  res.writeHead(404).end();
});

```

**Check this part.** if (req.url === '/health/ready') { res.writeHead(503, { 'Content-Type': 'application/json' }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-health-checks-shutdown-slos-0103-practice-2" type="testing-challenge" title="Verify the failure boundary in graceful-shutdown-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `graceful-shutdown-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · async function gracefulShutdown(signal) {.** Add this immediately after the preceding part in `graceful-shutdown-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-health-checks-shutdown-slos-0103
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  console.log(`\n[shutdown] 1. Received ${signal}; marking /health/ready as 503`);
  isShuttingDown = true;

  // Give load balancer a brief moment to observe 503 (shortened for lab)
  await delay(40);

  console.log('[shutdown] 2. Closing HTTP server & draining in-flight requests...');
  const httpClosed = new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  server.closeIdleConnections();

  await Promise.all([httpClosed, worker.shutdown()]);
  console.log('[shutdown] 2. All in-flight HTTP requests drained');

  await db.end();
  console.log(`[shutdown] 5. Done! Total DB queries succeeded: ${db.queriesCompleted}`);
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;
worker.start();

```

**Check this part.** async function gracefulShutdown(signal) { if (isShuttingDown) return; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · Wait for worker to start a tick, then fire 3 in-flight HTTP requests.** Add this immediately after the preceding part in `graceful-shutdown-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-health-checks-shutdown-slos-0103
// Wait for worker to start a tick, then fire 3 in-flight HTTP requests
await delay(80);
const inFlightRequests = [
  fetch(`${baseUrl}/process`),
  fetch(`${baseUrl}/process`),
  fetch(`${baseUrl}/process`),
];

// Trigger shutdown while requests & worker tick are mid-flight
await delay(30);
const shutdownPromise = gracefulShutdown('SIGTERM');

// Probe readiness during shutdown window
const readyDuringShutdown = await fetch(`${baseUrl}/health/ready`);
console.log(`[probe] /health/ready during shutdown -> HTTP ${readyDuringShutdown.status}`);

const results = await Promise.all(inFlightRequests);
console.log(
  `[clients] In-flight /process statuses: ${results.map((r) => r.status).join(', ')}`,
);

await shutdownPromise;
```

**Check this part.** Wait for worker to start a tick, then fire 3 in-flight HTTP requests const inFlightRequests = [ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-health-checks-shutdown-slos-0103" file="graceful-shutdown-lab.mjs" title="Complete graceful-shutdown-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// graceful-shutdown-lab.mjs
// Run with: node graceful-shutdown-lab.mjs
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

class FakeDbPool {
  constructor() {
    this.closed = false;
    this.queriesCompleted = 0;
  }

  async query(sql, latencyMs = 20) {
    if (this.closed) {
      throw new Error(`Query failed: pool already closed (${sql})`);
    }
    await delay(latencyMs);
    this.queriesCompleted++;
    return { rows: [{ ok: 1 }] };
  }

  async end() {
    this.closed = true;
    console.log('[shutdown] 4. PostgreSQL pool closed cleanly');
  }
}

class FakeWorker {
  constructor(db) {
    this.db = db;
    this.stopped = false;
    this.activeTick = null;
    this.timer = null;
  }

  start() {
    this.timer = setInterval(() => {
      if (this.stopped || this.activeTick) return;
      this.activeTick = this.runTick().finally(() => {
        this.activeTick = null;
      });
    }, 60);
  }

  async runTick() {
    console.log('[worker] Claimed job tick');
    await this.db.query('UPDATE documents SET status = INDEXED', 140);
    console.log('[worker] Finished job tick cleanly');
  }

  async shutdown() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.activeTick) {
      console.log('[shutdown] 3. Waiting for active worker tick to finish...');
      await this.activeTick;
    }
    console.log('[shutdown] 3. Background worker stopped cleanly');
  }
}

const db = new FakeDbPool();
const worker = new FakeWorker(db);
let isShuttingDown = false;

const server = http.createServer(async (req, res) => {
  if (req.url === '/health/live') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'live' }));
    return;
  }

  if (req.url === '/health/ready') {
    if (isShuttingDown) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'shutting_down' }));
      return;
    }
    try {
      await db.query('SELECT 1', 10);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ready' }));
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'unhealthy' }));
    }
    return;
  }

  if (req.url === '/process') {
    await db.query('INSERT INTO documents ...', 180);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ saved: true }));
    return;
  }

  res.writeHead(404).end();
});

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  console.log(`\n[shutdown] 1. Received ${signal}; marking /health/ready as 503`);
  isShuttingDown = true;

  // Give load balancer a brief moment to observe 503 (shortened for lab)
  await delay(40);

  console.log('[shutdown] 2. Closing HTTP server & draining in-flight requests...');
  const httpClosed = new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  server.closeIdleConnections();

  await Promise.all([httpClosed, worker.shutdown()]);
  console.log('[shutdown] 2. All in-flight HTTP requests drained');

  await db.end();
  console.log(`[shutdown] 5. Done! Total DB queries succeeded: ${db.queriesCompleted}`);
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;
worker.start();

// Wait for worker to start a tick, then fire 3 in-flight HTTP requests
await delay(80);
const inFlightRequests = [
  fetch(`${baseUrl}/process`),
  fetch(`${baseUrl}/process`),
  fetch(`${baseUrl}/process`),
];

// Trigger shutdown while requests & worker tick are mid-flight
await delay(30);
const shutdownPromise = gracefulShutdown('SIGTERM');

// Probe readiness during shutdown window
const readyDuringShutdown = await fetch(`${baseUrl}/health/ready`);
console.log(`[probe] /health/ready during shutdown -> HTTP ${readyDuringShutdown.status}`);

const results = await Promise.all(inFlightRequests);
console.log(
  `[clients] In-flight /process statuses: ${results.map((r) => r.status).join(', ')}`,
);

await shutdownPromise;
```
::::
Run the lab:

```bash
node graceful-shutdown-lab.mjs
```

Expected output:

```text
[worker] Claimed job tick

[shutdown] 1. Received SIGTERM; marking /health/ready as 503
[probe] /health/ready during shutdown -> HTTP 503
[shutdown] 2. Closing HTTP server & draining in-flight requests...
[shutdown] 3. Waiting for active worker tick to finish...
[worker] Finished job tick cleanly
[shutdown] 3. Background worker stopped cleanly
[clients] In-flight /process statuses: 200, 200, 200
[shutdown] 2. All in-flight HTTP requests drained
[shutdown] 4. PostgreSQL pool closed cleanly
[shutdown] 5. Done! Total DB queries succeeded: 4
```

Every single in-flight request returned `200`, the worker completed its write, `/health/ready` flipped immediately to `503`, and the database pool closed only after all four queries had safely finished.

## SLIs, SLOs, SLAs, and Error Budgets

How reliable is "reliable enough"? Attempting to reach **100% uptime** is an engineering anti-pattern: going from 99.9% to 99.999% often multiplies infrastructure cost by 10x and freezes feature development because every deploy carries risk. Site Reliability Engineering (SRE) replaces vague perfectionism with four precise concepts:

1. **SLI (Service Level Indicator)**: A carefully defined quantitative measurement of user-facing behavior.
   - *Availability SLI*: $\frac{\text{good HTTP responses (non-5xx)}}{\text{total valid HTTP requests}}$
   - *Latency SLI*: $\frac{\text{requests completing in } \le 300\text{ ms}}{\text{total valid HTTP requests}}$
   - *Pipeline Freshness SLI*: $\frac{\text{uploaded documents reaching INDEXED in } \le 30\text{ s}}{\text{total uploaded valid documents}}$

2. **SLO (Service Level Objective)**: An internal reliability target for an SLI over a rolling time window (usually 28 or 30 days).
   - Example DocuFlow Availability SLO: **99.9% of API requests succeed over any rolling 30-day window**.
   - Example DocuFlow Latency SLO: **99% of document search queries complete in $\le 300\text{ ms}$ over 30 days**.

3. **SLA (Service Level Agreement)**: An external legal/business contract with customers specifying consequences (such as billing credits) if reliability drops below a threshold. Your internal **SLO should always be stricter than your external SLA** (e.g., 99.9% SLO backing a 99.5% SLA) so engineers notice and fix degradation long before breaching customer contracts.

4. **Error Budget**: The allowable unreliability implied by an SLO:
   $$\text{Error Budget} = 1 - \text{SLO}$$

### Concrete DocuFlow Error Budget Calculations

A 30-day month contains $30 \times 24 \times 60 = 43,200\text{ minutes}$.

| Availability SLO | Monthly Error Budget (Time) | Allowed Failed Requests per 1,000,000 Requests | Typical Architecture Required |
| :--- | :--- | :--- | :--- |
| **99.0% ("two nines")** | 7 hours 12 minutes | 10,000 failures | Single instance, manual deploys |
| **99.9% ("three nines")** | **43 minutes 12 seconds** | **1,000 failures** | Automated health checks, graceful shutdown, managed DB |
| **99.95%** | 21 minutes 36 seconds | 500 failures | Multi-AZ instances, zero-downtime migrations, automated failover |
| **99.99% ("four nines")** | 4 minutes 19 seconds | 100 failures | Multi-zone active-active, automated canary rollbacks, strict chaos testing |

### How Engineering Teams Actually Use Error Budgets

An error budget transforms arguments between product velocity and operational stability into an objective policy:

- **Budget remaining > 20%**: Ship new DocuFlow features, schema migrations, and performance experiments normally.
- **Budget nearly exhausted (or fast burn rate — e.g., burning 10% of the monthly budget in 1 hour)**: Freeze risky feature launches and dedicate engineering time to reliability work—fixing flaky timeouts, adding missing indexes, or tightening automated tests.

This also solves **alert fatigue**. Instead of paging an engineer at 3:00 AM because CPU briefly touched 85% (which affected zero users), alert on **SLO burn rate** (e.g., *"At the current 5xx rate, DocuFlow will exhaust its entire 30-day error budget in 2 hours"*).

## Common Mistakes and Production Failure Scenarios

1. **Querying PostgreSQL inside `/health/live`**: Causes fleet-wide container restarts whenever PostgreSQL has a brief failover or network hiccup. Keep `/health/live` dependency-free.
2. **Checking fail-open caches inside `/health/ready`**: Causes Redis downtime to take down your entire API even though PostgreSQL can still serve traffic cleanly.
3. **Running `node` via `npm start` inside Docker containers**: `npm` as PID 1 frequently fails to forward `SIGTERM` cleanly to child `node` processes, causing 10-second hangs followed by `SIGKILL`. Always run `node dist/main.js` directly (you will apply this in Module 11's Dockerfile).
4. **Closing the DB pool before draining HTTP or workers**: Produces spurious `500` errors on every single rolling deployment. Always drain HTTP and workers first, then close DB and Redis pools last.
5. **Setting unmeasured or 99.999% SLOs**: An SLO you cannot measure from your metrics is a wish, not an objective; an overly strict SLO forces unnecessary operational paralysis. Start realistic (99.9%) and tighten only when customer needs justify the cost.

## Exercises and Knowledge Checks

1. **Error budget math**: DocuFlow serves 2.5 million API requests over 30 days with an Availability SLO of 99.95%. How many `5xx` responses are allowed in the 30-day error budget? If a broken release causes 5% of requests to fail at 100 req/s, how many seconds does it take to burn the **entire** monthly error budget?
2. **Probe classification**: For each condition below, state what `GET /health/live` and `GET /health/ready` should return (`200` or `503`):
   - The server just received `SIGTERM` and is draining 4 in-flight uploads.
   - PostgreSQL is reachable in 3 ms, but Redis is refusing connections.
   - PostgreSQL is unreachable (`connectionTimeoutMillis` exceeded).
   - The Node.js event loop is permanently frozen in an infinite synchronous `while (true)` loop.
3. **Modify the shutdown lab**: Update `graceful-shutdown-lab.mjs` to add a forced-exit failsafe timer (`timeoutMs = 150`) and test what happens if a single request hangs for 500 ms during shutdown. Why must `.unref()` be called on the failsafe timer?

## References and Further Reading

- [Google SRE Book: Service Level Objectives](https://sre.google/sre-book/service-level-objectives/)
- [Kubernetes Documentation: Configure Liveness, Readiness, and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [NestJS Documentation: Lifecycle Events and Shutdown Hooks](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [Node.js Documentation: `http.Server.closeIdleConnections()`](https://nodejs.org/api/http.html#servercloseidleconnections)
