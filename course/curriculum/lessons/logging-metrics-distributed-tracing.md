## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed:

- [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop) (how async continuations execute on one thread)
- [Middleware, Pipes, Guards, Interceptors, and Exception Filters](/lesson/nestjs-request-lifecycle) (cross-cutting HTTP lifecycle hooks)
- [Circuit Breakers, Bulkheads, Load Shedding, and Graceful Degradation](/lesson/circuit-breakers-graceful-degradation) (why degraded states must be observable)

By the end of this lesson, you will be able to:

1. Distinguish the **three pillars of observability**—structured logs, metrics, and distributed traces—and choose the right signal for alerting versus root-cause investigation.
2. Replace ad-hoc `console.log` text with **structured JSON logging** and redact sensitive fields (`Authorization`, cookies, password hashes, presigned URL query strings) before serialization.
3. Propagate a request correlation ID (`X-Request-ID`) automatically across `async`/`await`, timers, and database queries using Node.js `AsyncLocalStorage` without threading extra parameters through every function.
4. Instrument services with **RED metrics** (Rate, Errors, Duration) and **USE metrics** (Utilization, Saturation, Errors), and explain why averages hide tail latency while **histograms** preserve p95 and p99 visibility.
5. Trace requests across process boundaries using **W3C Trace Context (`traceparent`)** spans and OpenTelemetry concepts.

## The Motivating Problem: Debugging Production at 2:00 AM

Picture a customer reporting: *"Uploading my quarterly PDF just hung for 12 seconds and gave me a 500 error."* You open your server logs and see:

```text
Fetching document...
Connected to DB
Error: read ECONNRESET
Query finished in 4ms
User logged in
```

These logs are almost useless for four reasons:

1. **No correlation**: 50 concurrent requests interleave lines into the same `stdout` stream. You cannot tell which `Error: read ECONNRESET` belonged to the customer's upload.
2. **No machine-readable structure**: You cannot filter by `workspaceId="acme"`, `status>=500`, or `durationMs>1000` without brittle regular expressions.
3. **No aggregate view**: Reading text logs cannot answer *"What percentage of requests failed over the last 5 minutes?"* or *"Did our p99 latency double after yesterday's deploy?"*
4. **No timing breakdown**: Even if you find the failing request, you do not know whether the 12 seconds were spent waiting for a PostgreSQL pool slot, downloading from S3, or parsing PDF bytes.

**Observability** is the ability to understand the internal state of a running system purely from the external telemetry it emits—without attaching a debugger or SSHing into containers to add temporary `console.log` statements.

## The Three Pillars of Observability

Backend telemetry breaks down into three complementary signals. Each answers a different engineering question:

| Pillar | What It Records | Strengths | Weaknesses / Cost | Primary Use Case |
| :--- | :--- | :--- | :--- | :--- |
| **Logs** | Discrete timestamped event records (JSON objects) | Rich per-event context (`requestId`, `workspaceId`, error stack, SQL error code) | Expensive to store and query at high volume; poor for fast percentile math | Investigating *why* a specific request or worker job failed |
| **Metrics** | Pre-aggregated numeric time series (counters, gauges, histograms) | Tiny storage footprint, fixed cost regardless of traffic volume, fast alerting | Cannot explain *which* user or payload triggered a spike (low cardinality only) | Dashboards, SLO alerts, capacity planning, spotting regressions |
| **Traces** | Tree of timed **spans** following one request across services and dependencies | Shows exact critical path and parent-child timing across API -> DB -> Redis -> S3 -> Worker | High overhead if capturing 100% of traffic (usually sampled at 1–10% plus 100% of errors) | Diagnosing latency bottlenecks and cross-service call failures |

The magic happens when all three share a **correlation key** (`requestId` / `traceId`): a **metric** alert tells you p99 latency jumped at 14:32; a **trace** shows the delay happened inside an S3 download span; a **log** filtered by that `requestId` shows the exact error code and workspace affected.

```mermaid
flowchart LR
    REQ["Incoming HTTP Request (X-Request-ID / traceparent)"] --> MW["Request Context Middleware (AsyncLocalStorage)"]
    MW --> LOG["Structured JSON Logs (stdout -> Log Aggregator)"]
    MW --> MET["Metrics Registry (/metrics -> Prometheus)"]
    MW --> TRC["Trace Spans (OTLP -> Trace Collector)"]
    LOG -.->|"Correlated by requestId / traceId"| TRC
    MET -.->|"Alerts point to time window"| LOG
```

## Pillar 1: Structured JSON Logging and Safe Redaction

A structured log is a single-line JSON object written to `stdout` (one newline-delimited JSON record per event, often called **NDJSON**). Why `stdout` instead of local log files? In containers and systemd services, writing to `stdout` decouples your application from log rotation, disk-space exhaustion, and shipping—the runtime captures `stdout` and ships it reliably.

Compare unstructured text against a well-designed DocuFlow access log:

```json
{
  "timestamp": "2026-04-12T18:22:14.103Z",
  "level": "info",
  "event": "http.request.completed",
  "service": "docuflow",
  "requestId": "9d8a1c62-2f04-4f6c-90f1-28a3d7f6e4b1",
  "method": "POST",
  "path": "/api/v1/workspaces/acme/documents",
  "status": 201,
  "durationMs": 34.8
}
```

### Log Levels with Clear Semantics

- `debug`: Detailed diagnostic data (disabled by default in production).
- `info`: Normal lifecycle and business events (server started, request completed, document indexed, graceful shutdown began).
- `warn`: Unexpected but handled conditions (Redis connection refused and fell back to PostgreSQL, circuit breaker opened, invalid client request rate spike).
- `error`: Operation failed and requires investigation (unhandled 500 exception, PostgreSQL connection failure, job moved to dead-letter queue).

### Redacting Secrets and PII

Logs frequently outlive databases and are shared across engineering teams and third-party log vendors. **Never log raw secrets or credentials.** Always strip or replace:

- `Authorization` and `Cookie` HTTP headers (session tokens, Bearer tokens, API keys).
- Passwords, password hashes, and webhook `signing_secret` values.
- Query parameters on presigned S3 URLs (`X-Amz-Signature`, `X-Amz-Credential`)—log only the URL origin + pathname, never the signed query string!
- Full document body text (`extracted_text`), which may contain confidential customer contracts or personal data.

Build redaction centrally inside your logger serializer—recursively replacing keys matching `/pass|secret|token|authorization|cookie|signature/i` with `"[REDACTED]"`—so a single forgotten `logger.error({ req })` can never leak credentials.

## Propagating `X-Request-ID` with Node.js `AsyncLocalStorage`

Suppose `DocumentsController` calls `DocumentsService`, which calls `DocumentsRepository`, which calls `DatabaseService` and `RedisCacheService`. How does a warning logged deep inside `RedisCacheService` know the `requestId` of the HTTP request that triggered it?

- **The bad way**: Pass `requestId: string` as an extra parameter into every single method signature across 40 files.
- **The broken way**: Store `let currentRequestId` in a module-level global variable. Because Node.js interleaves concurrent requests on one event loop, Request B immediately overwrites Request A's ID during `await db.query(...)`!
- **The right way**: Use Node.js's built-in **`AsyncLocalStorage`** from `node:async_hooks`.

### How `AsyncLocalStorage` Works Internally

In JavaScript, there are no OS threads per request, so classic thread-local storage does not exist. Instead, Node.js tracks **asynchronous execution contexts**: whenever code inside `asyncLocalStorage.run(store, callback)` creates a `Promise`, schedules a `setTimeout`, registers an I/O callback in `libuv`, or awaits a database query, Node.js automatically attaches a reference to `store` onto that async continuation. When the callback resumes 20 milliseconds later—even after 50 other requests have run in between—`asyncLocalStorage.getStore()` returns **that exact request's store**.

### Validating Incoming `X-Request-ID` Headers

If an upstream reverse proxy or API client sends `X-Request-ID: req-abc-123`, reusing it lets you correlate proxy logs with DocuFlow logs. However, **never blindly trust arbitrary header strings**: an attacker could send newlines (`\r\n`) for log injection or a 10 KB string to bloat logs. Validate incoming IDs with a strict allowlist regex such as `/^[A-Za-z0-9._-]{1,64}$/`; if missing or invalid, generate a fresh `crypto.randomUUID()`. Always echo `X-Request-ID` back in the HTTP response headers so clients and support engineers can report the exact ID when something goes wrong.

## Pillar 2: Metrics, RED/USE Methods, and Why Averages Lie

A **metric** is a numeric measurement tagged with low-cardinality **labels** (such as `method="GET"`, `route="/api/v1/workspaces/:workspaceId/documents"`, `status_class="2xx"`).

### Critical Cardinality Rule

Never put unbounded values like `userId`, `documentId`, `requestId`, or raw URL paths (`/api/v1/workspaces/acme/documents/94f2a...`) into Prometheus metric labels! Every unique combination of label values creates a brand-new time series in memory. Putting `documentId` as a label causes **cardinality explosion** that OOM-kills both your Node.js app and your Prometheus server. Always normalize routes to parameterized templates (`/api/v1/workspaces/:workspaceId/documents/:id`).

### The Four Prometheus Metric Types

1. **Counter**: Monotonically increasing number (resets to 0 on process restart). Example: `http_requests_total`, `http_errors_total`. You compute rates (`rate(http_requests_total[5m])`) from counter deltas.
2. **Gauge**: Instantaneous value that goes up and down. Example: `http_in_flight_requests`, `pg_pool_active_connections`, `process_resident_memory_bytes`.
3. **Histogram**: Counts observations into predefined cumulative buckets (`le="0.01"`, `le="0.05"`, `le="0.1"`, `le="0.5"`, `le="1"`, `le="+Inf"`) plus `_sum` and `_count`. Crucial advantage: **histograms are aggregatable across multiple server replicas** (you can sum matching buckets from 5 API pods and compute fleet-wide p95/p99!).
4. **Summary**: Computes quantiles locally inside one process. Cannot be mathematically merged across multiple instances, so histograms are strongly preferred for distributed backends.

### RED and USE Frameworks

- **RED Method (for Request-Driven Services like DocuFlow API)**:
  - **R**ate: Requests per second (`http_requests_total`).
  - **E**rrors: Failed requests per second (`http_requests_total{status_class="5xx"}`).
  - **D**uration: Latency distribution (`http_request_duration_seconds_bucket`).
- **USE Method (for Resources like CPU, Memory, DB Pools, Queues)**:
  - **U**tilization: Fraction of resource busy (e.g., active PG connections / pool max).
  - **S**aturation: Queue depth waiting for the resource (e.g., `pool.waitingCount`, runnable queued jobs).
  - **E**rrors: Resource error counts (connection timeouts, OOM kills).

### Why Averages Hide User Pain

Suppose 99 requests complete in `10 ms` and 1 request hangs for `10,010 ms` (10 seconds):

- **Mean (average)**: $\frac{99 \times 10 + 10010}{100} = 110\text{ ms}$ — looks totally fine on a dashboard!
- **p50 (median)**: `10 ms` — looks blazingly fast!
- **p99**: `10,010 ms` — reveals that 1 in 100 requests is catastrophically broken.

Now remember that a typical web page makes 10–20 API calls per user session. Even if only 1% of API calls hit your slow p99 tail, the probability that a user making 20 requests experiences at least one slow call is:

$$1 - (0.99)^{20} \approx 18.2\%$$

Almost 1 in 5 users sees the slowness that an "average latency" graph completely hides. That is why backend engineers alert and optimize around **p95 and p99 latency** computed from histograms.

## Pillar 3: Distributed Tracing and W3C Trace Context

When a single user action crosses multiple hops—Reverse Proxy -> DocuFlow API -> PostgreSQL -> S3 -> Background Ingestion Worker—a **distributed trace** stitches the entire tree of timed operations (**spans**) together.

```mermaid
sequenceDiagram
    participant C as Client
    participant API as DocuFlow API (Span 1)
    participant PG as PostgreSQL (Span 2)
    participant S3 as S3 Storage (Span 3)
    C->>API: POST /uploads (traceparent: 00-4bf9...3609-00f0...b7ad-01)
    activate API
    API->>PG: INSERT document metadata (parent: Span 1, 14ms)
    PG-->>API: OK
    API->>S3: PutObject PDF bytes (parent: Span 1, 182ms)
    S3-->>API: 200 OK
    API-->>C: 201 Created (Total: 204ms)
    deactivate API
```

### Anatomy of a Span and `traceparent`

Every span records:
- `traceId` (128-bit / 32 hex chars): Shared across every service involved in the end-to-end transaction.
- `spanId` (64-bit / 16 hex chars): Unique identifier for this specific unit of work.
- `parentSpanId`: Links child spans (like a SQL query or S3 PUT) to their parent HTTP handler span.
- `startTime`, `endTime`, `status`, and key-value `attributes` (e.g., `db.system="postgresql"`, `http.route="/api/v1/workspaces/:workspaceId/documents"`).

The **W3C Trace Context** standard defines the HTTP header `traceparent`:

```text
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
             ^^ ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ ^^^^^^^^^^^^^^^^ ^^
             |  trace-id (32 hex)                parent-id (16)   flags (01 = sampled)
             version
```

In production Node.js backends, **OpenTelemetry (OTel)** is the vendor-neutral standard for tracing. OTel uses `AsyncLocalStorage` under the hood to track the active span, auto-instruments `node:http`, `pg`, and `fetch`, propagates `traceparent` headers automatically, and exports spans over OTLP to backends like Jaeger, Grafana Tempo, or Honeycomb. Understanding `AsyncLocalStorage` and `traceparent` means OpenTelemetry is no longer a black box.

## Runnable Lab: `AsyncLocalStorage` Logging and Prometheus Metrics Exposition

Let's build a complete, runnable Node.js 24 HTTP server that demonstrates:
1. `AsyncLocalStorage` propagating `requestId` across concurrent overlapping async requests without mixing them up.
2. Centralized JSON structured logging with automatic secret redaction.
3. A Prometheus text-format `/metrics` endpoint exposing RED counters and cumulative latency histogram buckets.

Save this file as `observability-lab.mjs` (requires **Node.js 24 built-ins only**):

**Build `logging-metrics-distributed-tracing-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · observability-lab.mjs.** Add this immediately after the preceding part in `logging-metrics-distributed-tracing-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-logging-metrics-distributed-tracing-0202
// observability-lab.mjs
// Run with: node observability-lab.mjs
import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const requestContext = new AsyncLocalStorage();
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SENSITIVE_KEY = /pass|secret|token|authorization|cookie/i;

function redact(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : redact(v);
  }
  return out;
}

```

**Check this part.** Run with: node observability-lab.mjs import http from 'node:http'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-logging-metrics-distributed-tracing-0202-practice-1" type="testing-challenge" title="Verify the failure boundary in logging-metrics-distributed-tracing-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `logging-metrics-distributed-tracing-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · function log(level, event, fields = {}) {.** Add this immediately after the preceding part in `logging-metrics-distributed-tracing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-logging-metrics-distributed-tracing-0202
function log(level, event, fields = {}) {
  const store = requestContext.getStore();
  const record = {
    timestamp: new Date().toISOString(),
    level,
    event,
    requestId: store?.requestId ?? null,
    ...redact(fields),
  };
  console.log(JSON.stringify(record));
}

// --- Lightweight Prometheus RED Metrics Registry ---
const BUCKETS_SEC = [0.01, 0.05, 0.1, 0.25, 0.5, 1.0];
const metrics = {
  requests: new Map(), // key: "method|route|statusClass" -> count
  durationBuckets: new Array(BUCKETS_SEC.length + 1).fill(0),
  durationSumSec: 0,
  durationCount: 0,
};

function recordHttpMetric(method, route, statusCode, durationMs) {
  const statusClass = `${Math.floor(statusCode / 100)}xx`;
  const key = `${method}|${route}|${statusClass}`;
  metrics.requests.set(key, (metrics.requests.get(key) ?? 0) + 1);

```

**Check this part.** function log(level, event, fields = {}) { const store = requestContext.getStore(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · const sec = durationMs / 1000;.** Add this immediately after the preceding part in `logging-metrics-distributed-tracing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-logging-metrics-distributed-tracing-0202
  const sec = durationMs / 1000;
  metrics.durationSumSec += sec;
  metrics.durationCount += 1;
  for (let i = 0; i < BUCKETS_SEC.length; i++) {
    if (sec <= BUCKETS_SEC[i]) metrics.durationBuckets[i]++;
  }
  metrics.durationBuckets[BUCKETS_SEC.length]++; // +Inf bucket
}

function renderPrometheusMetrics() {
  const lines = [
    '# HELP http_requests_total Total HTTP requests handled',
    '# TYPE http_requests_total counter',
  ];
  for (const [key, count] of metrics.requests.entries()) {
    const [method, route, statusClass] = key.split('|');
    lines.push(
      `http_requests_total{method="${method}",route="${route}",status_class="${statusClass}"} ${count}`,
    );
  }
  lines.push(
    '# HELP http_request_duration_seconds HTTP request latency histogram',
    '# TYPE http_request_duration_seconds histogram',
  );
  for (let i = 0; i < BUCKETS_SEC.length; i++) {
    lines.push(
      `http_request_duration_seconds_bucket{le="${BUCKETS_SEC[i]}"} ${metrics.durationBuckets[i]}`,
    );
  }
  lines.push(
    `http_request_duration_seconds_bucket{le="+Inf"} ${metrics.durationBuckets[BUCKETS_SEC.length]}`,
```

**Check this part.** const sec = durationMs / 1000; metrics.durationSumSec += sec; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · `http_request_duration_seconds_sum ${metrics.durationSumSec.toFixed(6)}`,.** Add this immediately after the preceding part in `logging-metrics-distributed-tracing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-logging-metrics-distributed-tracing-0202
    `http_request_duration_seconds_sum ${metrics.durationSumSec.toFixed(6)}`,
    `http_request_duration_seconds_count ${metrics.durationCount}`,
  );
  return `${lines.join('\n')}\n`;
}

// Simulated deep service call that NEVER receives requestId as a parameter
async function queryDatabase(workspaceId, slowMs) {
  await delay(slowMs);
  log('info', 'db.query.executed', {
    workspaceId,
    slowMs,
    // Demonstrate redaction even if sensitive metadata slips in
    authorization: 'Bearer super-secret-session-token',
  });
  return { workspaceId, count: 17 };
}

const server = http.createServer((req, res) => {
  const incomingId = req.headers['x-request-id'];
  const requestId =
    typeof incomingId === 'string' && SAFE_ID.test(incomingId)
      ? incomingId
      : randomUUID();

  requestContext.run({ requestId }, async () => {
    const start = performance.now();
    res.setHeader('X-Request-ID', requestId);

```

**Check this part.** `http_request_duration_seconds_sum ${metrics.durationSumSec.toFixed(6)}`, `http_request_duration_seconds_count ${metrics.durationCount}`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-logging-metrics-distributed-tracing-0202-practice-2" type="testing-challenge" title="Verify the failure boundary in logging-metrics-distributed-tracing-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `logging-metrics-distributed-tracing-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · const url = new URL(req.url ?? '/', 'http://127.0.0.1');.** Add this immediately after the preceding part in `logging-metrics-distributed-tracing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-logging-metrics-distributed-tracing-0202
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let route = url.pathname;

    try {
      if (url.pathname === '/metrics') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        res.end(renderPrometheusMetrics());
        return;
      }

      if (url.pathname === '/work') {
        const slowMs = Number(url.searchParams.get('ms') ?? 15);
        const workspaceId = url.searchParams.get('ws') ?? 'acme';
        const data = await queryDatabase(workspaceId, slowMs);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ requestId, data }));
      } else {
        route = '/not-found';
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not Found' }));
      }
    } catch (err) {
      res.statusCode = 500;
      log('error', 'http.request.failed', { error: err.message });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    } finally {
      const durationMs = Number((performance.now() - start).toFixed(2));
      if (url.pathname !== '/metrics') {
        recordHttpMetric(req.method ?? 'GET', route, res.statusCode, durationMs);
```

**Check this part.** const url = new URL(req.url ?? '/', 'http://127.0.0.1'); let route = url.pathname; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · log('info', 'http.request.completed', {.** Add this immediately after the preceding part in `logging-metrics-distributed-tracing-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-logging-metrics-distributed-tracing-0202
        log('info', 'http.request.completed', {
          method: req.method,
          route,
          status: res.statusCode,
          durationMs,
        });
      }
    }
  });
});

// Self-contained test driver
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

// Fire two overlapping concurrent requests with distinct X-Request-IDs
const [r1, r2] = await Promise.all([
  fetch(`${baseUrl}/work?ws=acme&ms=80`, { headers: { 'X-Request-ID': 'req-slow-1' } }),
  fetch(`${baseUrl}/work?ws=beta&ms=15`, { headers: { 'X-Request-ID': 'req-fast-2' } }),
]);
await r1.json();
await r2.json();

// Scrape /metrics
const metricsRes = await fetch(`${baseUrl}/metrics`);
console.log('\n--- /metrics Prometheus Exposition ---');
console.log(await metricsRes.text());

server.close();
```

**Check this part.** log('info', 'http.request.completed', { Self-contained test driver Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-logging-metrics-distributed-tracing-0202" file="logging-metrics-distributed-tracing-lab.mjs" title="Complete logging-metrics-distributed-tracing-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// observability-lab.mjs
// Run with: node observability-lab.mjs
import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const requestContext = new AsyncLocalStorage();
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SENSITIVE_KEY = /pass|secret|token|authorization|cookie/i;

function redact(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : redact(v);
  }
  return out;
}

function log(level, event, fields = {}) {
  const store = requestContext.getStore();
  const record = {
    timestamp: new Date().toISOString(),
    level,
    event,
    requestId: store?.requestId ?? null,
    ...redact(fields),
  };
  console.log(JSON.stringify(record));
}

// --- Lightweight Prometheus RED Metrics Registry ---
const BUCKETS_SEC = [0.01, 0.05, 0.1, 0.25, 0.5, 1.0];
const metrics = {
  requests: new Map(), // key: "method|route|statusClass" -> count
  durationBuckets: new Array(BUCKETS_SEC.length + 1).fill(0),
  durationSumSec: 0,
  durationCount: 0,
};

function recordHttpMetric(method, route, statusCode, durationMs) {
  const statusClass = `${Math.floor(statusCode / 100)}xx`;
  const key = `${method}|${route}|${statusClass}`;
  metrics.requests.set(key, (metrics.requests.get(key) ?? 0) + 1);

  const sec = durationMs / 1000;
  metrics.durationSumSec += sec;
  metrics.durationCount += 1;
  for (let i = 0; i < BUCKETS_SEC.length; i++) {
    if (sec <= BUCKETS_SEC[i]) metrics.durationBuckets[i]++;
  }
  metrics.durationBuckets[BUCKETS_SEC.length]++; // +Inf bucket
}

function renderPrometheusMetrics() {
  const lines = [
    '# HELP http_requests_total Total HTTP requests handled',
    '# TYPE http_requests_total counter',
  ];
  for (const [key, count] of metrics.requests.entries()) {
    const [method, route, statusClass] = key.split('|');
    lines.push(
      `http_requests_total{method="${method}",route="${route}",status_class="${statusClass}"} ${count}`,
    );
  }
  lines.push(
    '# HELP http_request_duration_seconds HTTP request latency histogram',
    '# TYPE http_request_duration_seconds histogram',
  );
  for (let i = 0; i < BUCKETS_SEC.length; i++) {
    lines.push(
      `http_request_duration_seconds_bucket{le="${BUCKETS_SEC[i]}"} ${metrics.durationBuckets[i]}`,
    );
  }
  lines.push(
    `http_request_duration_seconds_bucket{le="+Inf"} ${metrics.durationBuckets[BUCKETS_SEC.length]}`,
    `http_request_duration_seconds_sum ${metrics.durationSumSec.toFixed(6)}`,
    `http_request_duration_seconds_count ${metrics.durationCount}`,
  );
  return `${lines.join('\n')}\n`;
}

// Simulated deep service call that NEVER receives requestId as a parameter
async function queryDatabase(workspaceId, slowMs) {
  await delay(slowMs);
  log('info', 'db.query.executed', {
    workspaceId,
    slowMs,
    // Demonstrate redaction even if sensitive metadata slips in
    authorization: 'Bearer super-secret-session-token',
  });
  return { workspaceId, count: 17 };
}

const server = http.createServer((req, res) => {
  const incomingId = req.headers['x-request-id'];
  const requestId =
    typeof incomingId === 'string' && SAFE_ID.test(incomingId)
      ? incomingId
      : randomUUID();

  requestContext.run({ requestId }, async () => {
    const start = performance.now();
    res.setHeader('X-Request-ID', requestId);

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let route = url.pathname;

    try {
      if (url.pathname === '/metrics') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        res.end(renderPrometheusMetrics());
        return;
      }

      if (url.pathname === '/work') {
        const slowMs = Number(url.searchParams.get('ms') ?? 15);
        const workspaceId = url.searchParams.get('ws') ?? 'acme';
        const data = await queryDatabase(workspaceId, slowMs);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ requestId, data }));
      } else {
        route = '/not-found';
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not Found' }));
      }
    } catch (err) {
      res.statusCode = 500;
      log('error', 'http.request.failed', { error: err.message });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    } finally {
      const durationMs = Number((performance.now() - start).toFixed(2));
      if (url.pathname !== '/metrics') {
        recordHttpMetric(req.method ?? 'GET', route, res.statusCode, durationMs);
        log('info', 'http.request.completed', {
          method: req.method,
          route,
          status: res.statusCode,
          durationMs,
        });
      }
    }
  });
});

// Self-contained test driver
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

// Fire two overlapping concurrent requests with distinct X-Request-IDs
const [r1, r2] = await Promise.all([
  fetch(`${baseUrl}/work?ws=acme&ms=80`, { headers: { 'X-Request-ID': 'req-slow-1' } }),
  fetch(`${baseUrl}/work?ws=beta&ms=15`, { headers: { 'X-Request-ID': 'req-fast-2' } }),
]);
await r1.json();
await r2.json();

// Scrape /metrics
const metricsRes = await fetch(`${baseUrl}/metrics`);
console.log('\n--- /metrics Prometheus Exposition ---');
console.log(await metricsRes.text());

server.close();
```
::::
Run the experiment:

```bash
node observability-lab.mjs
```

Expected output (timestamps and exact millisecond measurements vary slightly):

```text
{"timestamp":"...","level":"info","event":"db.query.executed","requestId":"req-fast-2","workspaceId":"beta","slowMs":15,"authorization":"[REDACTED]"}
{"timestamp":"...","level":"info","event":"http.request.completed","requestId":"req-fast-2","method":"GET","route":"/work","status":200,"durationMs":21.4}
{"timestamp":"...","level":"info","event":"db.query.executed","requestId":"req-slow-1","workspaceId":"acme","slowMs":80,"authorization":"[REDACTED]"}
{"timestamp":"...","level":"info","event":"http.request.completed","requestId":"req-slow-1","method":"GET","route":"/work","status":200,"durationMs":83.2}

--- /metrics Prometheus Exposition ---
# HELP http_requests_total Total HTTP requests handled
# TYPE http_requests_total counter
http_requests_total{method="GET",route="/work",status_class="2xx"} 2
# HELP http_request_duration_seconds HTTP request latency histogram
# TYPE http_request_duration_seconds histogram
http_request_duration_seconds_bucket{le="0.01"} 0
http_request_duration_seconds_bucket{le="0.05"} 1
http_request_duration_seconds_bucket{le="0.1"} 2
http_request_duration_seconds_bucket{le="0.25"} 2
http_request_duration_seconds_bucket{le="0.5"} 2
http_request_duration_seconds_bucket{le="1"} 2
http_request_duration_seconds_bucket{le="+Inf"} 2
http_request_duration_seconds_sum 0.104600
http_request_duration_seconds_count 2
```

Notice three crucial details in that output:
1. Even though `req-slow-1` started first and `req-fast-2` finished in the middle of `req-slow-1`'s `await delay(80)`, `AsyncLocalStorage` kept their `requestId` values completely isolated inside `queryDatabase()` with zero parameter passing.
2. The sensitive `authorization` field was automatically sanitized to `"[REDACTED]"`.
3. The histogram buckets are **cumulative**: the 21 ms request incremented `le="0.05"` and every larger bucket; the 83 ms request incremented `le="0.1"` and every larger bucket.

## Common Mistakes and Production Failure Scenarios

1. **Label cardinality explosions**: Adding `req.originalUrl` (with IDs or query strings) to a Prometheus counter turns 10 routes into 10,000,000 unique series and crashes the server with out-of-memory errors. Always use the matched Express/NestJS route pattern (`req.route?.path`) or a fixed fallback (`"unmatched"`).
2. **Logging full request bodies or `Error` objects containing Axios/SDK configs**: HTTP client libraries often attach request headers (`Authorization`) onto thrown error objects. Serialize only `err.name`, `err.message`, `err.code`, and `err.stack`—never dump raw third-party error objects directly to JSON.
3. **Logging inside tight loops**: Writing 50,000 JSON lines per second to `stdout` can saturate the synchronous write buffer or log collector pipe, blocking the Node.js event loop. Emit **one canonical wide event** per request or background job rather than 15 chatty debug lines.
4. **Losing `AsyncLocalStorage` context across legacy callback queues**: While native Promises, timers, and `node:http` preserve `AsyncLocalStorage` automatically, custom in-memory event queues or object pools created before `.run()` can lose context unless wrapped with `AsyncResource.bind()`.
5. **Exposing `/metrics` publicly on the open internet**: Prometheus endpoints reveal traffic volume, route names, error rates, and memory usage. In production, restrict `/metrics` to an internal network interface, reverse proxy allowlist, or authenticated scrape token.

## Exercises and Knowledge Checks

1. **Extend the histogram lab**: Add a `http_in_flight_requests` **gauge** to `observability-lab.mjs` that increments when a request enters and decrements in `finally`. Verify it returns to `0` after concurrent requests finish.
2. **Trace context parsing**: Write a small function `parseTraceparent(header)` that validates the W3C `traceparent` format (`00-<32hex>-<16hex>-<2hex>`), rejects all-zero `traceId` or `spanId`, and returns `{ traceId, parentSpanId, sampled }`.
3. **Cardinality audit**: Which of these Prometheus label keys are safe, and which are dangerous? Explain why:
   - `method` (`GET`, `POST`, `DELETE`)
   - `workspace_id` (100,000 SaaS tenants)
   - `status_class` (`2xx`, `4xx`, `5xx`)
   - `error_code` (PostgreSQL SQLSTATE like `23505`, `57014`)
4. **Tail latency calculation**: A DocuFlow endpoint has p50 = 15 ms and p99 = 1,800 ms. A dashboard page fires 12 API calls on load. What is the probability a user sees at least one request slower than 1,800 ms?

## References and Further Reading

- [Node.js Documentation: `AsyncLocalStorage` (Asynchronous Context Tracking)](https://nodejs.org/api/async_context.html)
- [Prometheus Documentation: Metric Types and Histograms](https://prometheus.io/docs/concepts/metric_types/)
- [W3C Trace Context Specification (`traceparent`)](https://www.w3.org/TR/trace-context/)
- [Google SRE Book: Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
