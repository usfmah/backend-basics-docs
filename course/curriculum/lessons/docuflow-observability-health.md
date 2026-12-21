## Where DocuFlow Stands and Milestone 8A Part 1 Goals

At the end of Module 8 (Milestone 7), DocuFlow is a feature-rich, multi-tenant document platform with PostgreSQL 17 persistence, `scrypt` authentication and revocable sessions, workspace RBAC, private S3 storage with presigned URLs and quotas, a durable `SKIP LOCKED` PDF/text ingestion worker, GIN full-text search, and fail-open Redis caching for workspace counts.

However, from an operational standpoint, DocuFlow is still flying blind:

- Requests have no correlation ID (`X-Request-ID`) tying HTTP responses to server logs.
- There is no structured JSON access or error logging—only raw console output.
- There is no `/metrics` endpoint exposing request rates, error counts, or latency histogram buckets.
- Health checking is still a basic `GET /health` endpoint that does not distinguish **process liveness** from **database readiness**.

In **Milestone 8A, Part 1** (this lesson), you will build DocuFlow's complete observability and health-probing layer:

1. Create `ObservabilityModule` with `RequestContextService` (`AsyncLocalStorage`) and `StructuredLoggerService` (NDJSON output with automatic secret redaction).
2. Implement `RequestObservabilityMiddleware` generating/validating `X-Request-ID`, setting baseline hardening headers (`X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`), recording timing, and emitting structured access logs.
3. Build `MetricsService` and `MetricsController` exposing Prometheus text-format `/metrics` with RED counters (`docuflow_http_requests_total`, `docuflow_http_errors_total`), an in-flight gauge, and cumulative latency histogram buckets.
4. Upgrade `HealthController` into distinct `/health/live` (zero external I/O) and `/health/ready` (bounded-timeout PostgreSQL `SELECT 1` probe returning `200` or `503`), plus comprehensive Vitest + Supertest verification tests.

In [DocuFlow Milestone 8A: Graceful Shutdown, Timeouts, and Fail-Fast Configuration](/lesson/docuflow-shutdown-config-resilience), you will complete Milestone 8A by adding fail-fast startup environment validation, layered HTTP/PostgreSQL/S3 timeouts, and deterministic `SIGTERM` shutdown draining.

## Why This Milestone Matters (and Prerequisites)

Before coding, ensure you have completed:

- [Structured Logging, Request Correlation, Metrics, and Distributed Tracing](/lesson/logging-metrics-distributed-tracing) (`AsyncLocalStorage`, RED metrics, histograms, and log redaction)
- [Liveness and Readiness Probes, Graceful Shutdown, SLIs, and SLOs](/lesson/health-checks-shutdown-slos) (`/health/live` vs `/health/ready` separation)
- [DocuFlow Milestone 7: Redis Caching, Invalidation, and Fail-Open Degradation](/lesson/docuflow-redis-caching)

## Expected Architecture and Directory Structure

```mermaid
flowchart LR
    CLIENT["Client / Load Balancer / Prometheus"] --> MW["RequestObservabilityMiddleware (X-Request-ID + Headers + Timer)"]
    MW --> ALS["RequestContextService (AsyncLocalStorage)"]
    MW --> MET["MetricsService (Counters + Histogram Buckets)"]
    MW --> LOG["StructuredLoggerService (JSON + Redaction)"]
    MW --> ROUTES["NestJS Controllers"]
    ROUTES --> LIVE["GET /health/live (No DB I/O)"]
    ROUTES --> READY["GET /health/ready (Bounded PG SELECT 1)"]
    ROUTES --> METCTRL["GET /metrics (Prometheus text/plain)"]
    READY --> DB["DatabaseService (PostgreSQL 17)"]
```

Files you will create or update in `docuflow/`:

```text
docuflow/
├── src/
│   ├── app.module.ts                           # Register ObservabilityModule & global middleware
│   ├── main.ts                                 # Disable x-powered-by, log structured startup event
│   ├── observability/
│   │   ├── observability.module.ts             # @Global() module exporting context, logger, metrics
│   │   ├── request-context.service.ts          # AsyncLocalStorage wrapper for X-Request-ID
│   │   ├── structured-logger.service.ts        # Safe NDJSON logger with recursive secret redaction
│   │   ├── metrics.service.ts                  # RED counters, in-flight gauge & latency histogram
│   │   ├── metrics.controller.ts               # GET /metrics (Prometheus exposition format)
│   │   └── request-observability.middleware.ts # Request ID, security headers, access logs & metrics
│   └── health/
│       ├── health.module.ts                    # Imports DatabaseModule
│       └── health.controller.ts                # GET /health/live, GET /health/ready, GET /health
└── test/
    └── observability-health.spec.ts            # Vitest + Supertest verification suite
```

No new npm packages are required! Everything in this lesson runs on **Node.js 24 built-ins** (`node:async_hooks`, `node:crypto`) and your existing NestJS 12 + `pg` + Vitest + Supertest stack.

## Step 1: Build `RequestContextService` and `StructuredLoggerService`

Create the observability directory:

```bash
mkdir -p src/observability
```

### 1. `src/observability/request-context.service.ts`

This provider wraps `AsyncLocalStorage` so any service or repository can retrieve the active `requestId` without changing method signatures.

```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';

export interface RequestContextStore {
  readonly requestId: string;
  readonly startedAt: number;
}

@Injectable()
export class RequestContextService {
  private readonly storage = new AsyncLocalStorage<RequestContextStore>();

  run<T>(store: RequestContextStore, callback: () => T): T {
    return this.storage.run(store, callback);
  }

  getStore(): RequestContextStore | undefined {
    return this.storage.getStore();
  }

  getRequestId(): string | null {
    return this.storage.getStore()?.requestId ?? null;
  }
}
```

### 2. `src/observability/structured-logger.service.ts`

This logger automatically injects `timestamp`, `service`, `level`, and the current `requestId` from `RequestContextService`, recursively redacts secrets, and writes single-line JSON to `stdout` (or `stderr` for `error`). During automated tests (`NODE_ENV === 'test'`), it still captures or suppresses noisy console spam cleanly—and exposes an optional sink hook so tests can assert exact emitted JSON log records!

**Build `docuflow-observability-health-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · import { Injectable } from '@nestjs/common';.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0110
import { Injectable } from '@nestjs/common';
import { RequestContextService } from './request-context.service.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  service: string;
  requestId: string | null;
  [key: string]: unknown;
}

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|authorization|cookie|signature|credential/i;

```

**Check this part.** import { Injectable } from '@nestjs/common'; import { RequestContextService } from './request-context.service.js'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-observability-health-0110-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-observability-health-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-observability-health-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · function sanitizeValue(value: unknown, depth = 0): unknown {.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0110
function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      code: (value as NodeJS.ErrnoException).code,
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      clean[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? '[REDACTED]'
        : sanitizeValue(val, depth + 1);
    }
    return clean;
  }
  return value;
}

@Injectable()
export class StructuredLoggerService {
  private sink: ((record: LogRecord) => void) | null = null;

  constructor(private readonly context: RequestContextService) {}

```

**Check this part.** function sanitizeValue(value: unknown, depth = 0): unknown { if (depth > 6) return '[MAX_DEPTH]'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · /** Allows tests to inspect emitted JSON records deterministically. */.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0110
  /** Allows tests to inspect emitted JSON records deterministically. */
  setSink(sink: ((record: LogRecord) => void) | null): void {
    this.sink = sink;
  }

  info(event: string, fields: Record<string, unknown> = {}): void {
    this.emit('info', event, fields);
  }

  warn(event: string, fields: Record<string, unknown> = {}): void {
    this.emit('warn', event, fields);
  }

  error(event: string, fields: Record<string, unknown> = {}): void {
    this.emit('error', event, fields);
  }

```

**Check this part.** /** Allows tests to inspect emitted JSON records deterministically. */ setSink(sink: ((record: LogRecord) => void) | null): void { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-observability-health-0110-practice-2" type="testing-challenge" title="Verify the failure boundary in docuflow-observability-health-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `docuflow-observability-health-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · private emit(.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0110
  private emit(
    level: LogLevel,
    event: string,
    fields: Record<string, unknown>,
  ): void {
    const cleanFields = sanitizeValue(fields) as Record<string, unknown>;
    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      event,
      service: 'docuflow',
      requestId: this.context.getRequestId(),
      ...cleanFields,
    };

    if (this.sink) {
      this.sink(record);
      return;
    }

    if (process.env.NODE_ENV === 'test') {
      return;
    }

```

**Check this part.** fields: Record<string, unknown>, const cleanFields = sanitizeValue(fields) as Record<string, unknown>; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · const line = JSON.stringify(record);.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0110
    const line = JSON.stringify(record);
    if (level === 'error') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
}
```

**Check this part.** const line = JSON.stringify(record); process.stderr.write(`${line}\n`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-observability-health-0110" file="docuflow-observability-health-lab.mjs" title="Complete docuflow-observability-health-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import { Injectable } from '@nestjs/common';
import { RequestContextService } from './request-context.service.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  service: string;
  requestId: string | null;
  [key: string]: unknown;
}

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|authorization|cookie|signature|credential/i;

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      code: (value as NodeJS.ErrnoException).code,
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      clean[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? '[REDACTED]'
        : sanitizeValue(val, depth + 1);
    }
    return clean;
  }
  return value;
}

@Injectable()
export class StructuredLoggerService {
  private sink: ((record: LogRecord) => void) | null = null;

  constructor(private readonly context: RequestContextService) {}

  /** Allows tests to inspect emitted JSON records deterministically. */
  setSink(sink: ((record: LogRecord) => void) | null): void {
    this.sink = sink;
  }

  info(event: string, fields: Record<string, unknown> = {}): void {
    this.emit('info', event, fields);
  }

  warn(event: string, fields: Record<string, unknown> = {}): void {
    this.emit('warn', event, fields);
  }

  error(event: string, fields: Record<string, unknown> = {}): void {
    this.emit('error', event, fields);
  }

  private emit(
    level: LogLevel,
    event: string,
    fields: Record<string, unknown>,
  ): void {
    const cleanFields = sanitizeValue(fields) as Record<string, unknown>;
    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      event,
      service: 'docuflow',
      requestId: this.context.getRequestId(),
      ...cleanFields,
    };

    if (this.sink) {
      this.sink(record);
      return;
    }

    if (process.env.NODE_ENV === 'test') {
      return;
    }

    const line = JSON.stringify(record);
    if (level === 'error') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
}
```
::::
> **Why `sanitizeValue` checks `depth > 6`:** Accidentally passing an object with circular references (such as a raw Express request or socket) into `JSON.stringify` throws a `TypeError`. Bounding recursion depth and extracting only `{ name, message, code }` from `Error` instances guarantees logging can never crash an exception handler.

## Step 2: Build `MetricsService` and `MetricsController`

### 1. `src/observability/metrics.service.ts`

`MetricsService` tracks:
- Total HTTP requests by `{ method, route, status_class }` (low-cardinality normalized routes!)
- Total server errors (`5xx`)
- Current `inFlightRequests` gauge
- Cumulative latency histogram buckets (`0.005`, `0.01`, `0.025`, `0.05`, `0.1`, `0.25`, `0.5`, `1`, `2.5`, `5`, `+Inf` seconds)
- Summary counters (`requests`, `errors`, `totalMs`) for lightweight JSON inspection in readiness/diagnostics.

**Build `docuflow-observability-health-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · import { Injectable } from '@nestjs/common';.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0223
import { Injectable } from '@nestjs/common';

const HISTOGRAM_BUCKETS_SEC = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
] as const;

export interface MetricsSnapshot {
  requests: number;
  errors: number;
  inFlight: number;
  totalMs: number;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

@Injectable()
export class MetricsService {
  private totalRequests = 0;
  private totalErrors = 0;
  private totalMs = 0;
  private inFlight = 0;

  private readonly requestsByRoute = new Map<string, number>();
  private readonly durationBuckets = new Array<number>(
    HISTOGRAM_BUCKETS_SEC.length + 1,
  ).fill(0);
  private durationSumSec = 0;
  private durationCount = 0;

```

**Check this part.** import { Injectable } from '@nestjs/common'; const HISTOGRAM_BUCKETS_SEC = [ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-observability-health-0223-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-observability-health-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-observability-health-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · incrementInFlight(): void {.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0223
  incrementInFlight(): void {
    this.inFlight += 1;
  }

  decrementInFlight(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  observeHttpRequest(
    method: string,
    route: string,
    statusCode: number,
    durationMs: number,
  ): void {
    this.totalRequests += 1;
    this.totalMs += Math.round(durationMs);
    if (statusCode >= 500) {
      this.totalErrors += 1;
    }

    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const key = `${method.toUpperCase()}|${route}|${statusClass}`;
    this.requestsByRoute.set(key, (this.requestsByRoute.get(key) ?? 0) + 1);

    const seconds = Math.max(0, durationMs / 1000);
    this.durationSumSec += seconds;
    this.durationCount += 1;

```

**Check this part.** incrementInFlight(): void { decrementInFlight(): void { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · for (let i = 0; i < HISTOGRAM_BUCKETS_SEC.length; i += 1) {.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0223
    for (let i = 0; i < HISTOGRAM_BUCKETS_SEC.length; i += 1) {
      if (seconds <= HISTOGRAM_BUCKETS_SEC[i]) {
        this.durationBuckets[i] += 1;
      }
    }
    this.durationBuckets[HISTOGRAM_BUCKETS_SEC.length] += 1; // +Inf
  }

  getSnapshot(): MetricsSnapshot {
    return {
      requests: this.totalRequests,
      errors: this.totalErrors,
      inFlight: this.inFlight,
      totalMs: this.totalMs,
    };
  }

  renderPrometheus(): string {
    const lines: string[] = [
      '# HELP docuflow_http_requests_total Total HTTP requests handled by DocuFlow',
      '# TYPE docuflow_http_requests_total counter',
    ];

    for (const [key, count] of this.requestsByRoute.entries()) {
      const [method, route, statusClass] = key.split('|');
      lines.push(
        `docuflow_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status_class="${escapeLabel(statusClass)}"} ${count}`,
      );
    }

```

**Check this part.** for (let i = 0; i < HISTOGRAM_BUCKETS_SEC.length; i += 1) { if (seconds <= HISTOGRAM_BUCKETS_SEC[i]) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · '# HELP docuflow_http_errors_total Total HTTP 5xx responses returned by DocuFlow',.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0223
    lines.push(
      '# HELP docuflow_http_errors_total Total HTTP 5xx responses returned by DocuFlow',
      '# TYPE docuflow_http_errors_total counter',
      `docuflow_http_errors_total ${this.totalErrors}`,
      '# HELP docuflow_http_in_flight_requests Current number of active HTTP requests',
      '# TYPE docuflow_http_in_flight_requests gauge',
      `docuflow_http_in_flight_requests ${this.inFlight}`,
      '# HELP docuflow_http_request_duration_seconds HTTP request latency histogram in seconds',
      '# TYPE docuflow_http_request_duration_seconds histogram',
    );

    for (let i = 0; i < HISTOGRAM_BUCKETS_SEC.length; i += 1) {
      lines.push(
        `docuflow_http_request_duration_seconds_bucket{le="${HISTOGRAM_BUCKETS_SEC[i]}"} ${this.durationBuckets[i]}`,
      );
    }

    lines.push(
      `docuflow_http_request_duration_seconds_bucket{le="+Inf"} ${this.durationBuckets[HISTOGRAM_BUCKETS_SEC.length]}`,
      `docuflow_http_request_duration_seconds_sum ${this.durationSumSec.toFixed(6)}`,
      `docuflow_http_request_duration_seconds_count ${this.durationCount}`,
    );

    return `${lines.join('\n')}\n`;
  }
}
```

**Check this part.** '# HELP docuflow_http_errors_total Total HTTP 5xx responses returned by DocuFlow', '# TYPE docuflow_http_errors_total counter', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-observability-health-0223" file="docuflow-observability-health-lab.mjs" title="Complete docuflow-observability-health-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import { Injectable } from '@nestjs/common';

const HISTOGRAM_BUCKETS_SEC = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
] as const;

export interface MetricsSnapshot {
  requests: number;
  errors: number;
  inFlight: number;
  totalMs: number;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

@Injectable()
export class MetricsService {
  private totalRequests = 0;
  private totalErrors = 0;
  private totalMs = 0;
  private inFlight = 0;

  private readonly requestsByRoute = new Map<string, number>();
  private readonly durationBuckets = new Array<number>(
    HISTOGRAM_BUCKETS_SEC.length + 1,
  ).fill(0);
  private durationSumSec = 0;
  private durationCount = 0;

  incrementInFlight(): void {
    this.inFlight += 1;
  }

  decrementInFlight(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  observeHttpRequest(
    method: string,
    route: string,
    statusCode: number,
    durationMs: number,
  ): void {
    this.totalRequests += 1;
    this.totalMs += Math.round(durationMs);
    if (statusCode >= 500) {
      this.totalErrors += 1;
    }

    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const key = `${method.toUpperCase()}|${route}|${statusClass}`;
    this.requestsByRoute.set(key, (this.requestsByRoute.get(key) ?? 0) + 1);

    const seconds = Math.max(0, durationMs / 1000);
    this.durationSumSec += seconds;
    this.durationCount += 1;

    for (let i = 0; i < HISTOGRAM_BUCKETS_SEC.length; i += 1) {
      if (seconds <= HISTOGRAM_BUCKETS_SEC[i]) {
        this.durationBuckets[i] += 1;
      }
    }
    this.durationBuckets[HISTOGRAM_BUCKETS_SEC.length] += 1; // +Inf
  }

  getSnapshot(): MetricsSnapshot {
    return {
      requests: this.totalRequests,
      errors: this.totalErrors,
      inFlight: this.inFlight,
      totalMs: this.totalMs,
    };
  }

  renderPrometheus(): string {
    const lines: string[] = [
      '# HELP docuflow_http_requests_total Total HTTP requests handled by DocuFlow',
      '# TYPE docuflow_http_requests_total counter',
    ];

    for (const [key, count] of this.requestsByRoute.entries()) {
      const [method, route, statusClass] = key.split('|');
      lines.push(
        `docuflow_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status_class="${escapeLabel(statusClass)}"} ${count}`,
      );
    }

    lines.push(
      '# HELP docuflow_http_errors_total Total HTTP 5xx responses returned by DocuFlow',
      '# TYPE docuflow_http_errors_total counter',
      `docuflow_http_errors_total ${this.totalErrors}`,
      '# HELP docuflow_http_in_flight_requests Current number of active HTTP requests',
      '# TYPE docuflow_http_in_flight_requests gauge',
      `docuflow_http_in_flight_requests ${this.inFlight}`,
      '# HELP docuflow_http_request_duration_seconds HTTP request latency histogram in seconds',
      '# TYPE docuflow_http_request_duration_seconds histogram',
    );

    for (let i = 0; i < HISTOGRAM_BUCKETS_SEC.length; i += 1) {
      lines.push(
        `docuflow_http_request_duration_seconds_bucket{le="${HISTOGRAM_BUCKETS_SEC[i]}"} ${this.durationBuckets[i]}`,
      );
    }

    lines.push(
      `docuflow_http_request_duration_seconds_bucket{le="+Inf"} ${this.durationBuckets[HISTOGRAM_BUCKETS_SEC.length]}`,
      `docuflow_http_request_duration_seconds_sum ${this.durationSumSec.toFixed(6)}`,
      `docuflow_http_request_duration_seconds_count ${this.durationCount}`,
    );

    return `${lines.join('\n')}\n`;
  }
}
```
::::
### 2. `src/observability/metrics.controller.ts`

```ts
import { Controller, Get, Header } from '@nestjs/common';
import { MetricsService } from './metrics.service.js';

@Controller('metrics')
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  getMetrics(): string {
    return this.metrics.renderPrometheus();
  }
}
```

## Step 3: Build `RequestObservabilityMiddleware` and `ObservabilityModule`

### 1. `src/observability/request-observability.middleware.ts`

Pay close attention to two subtle details in this middleware:
1. **Route normalization**: At `res.on('finish')`, Express has already matched the route handler, so `req.route?.path` contains the low-cardinality template (e.g., `/:id` with `req.baseUrl` `/api/v1/workspaces/:workspaceId/documents`). If no route matched (`404`), we record `"unmatched"` instead of raw `req.originalUrl` so 404 scanners can never trigger Prometheus cardinality explosions.
2. **Baseline response hardening headers**: Every response gets `X-Request-ID`, `X-Content-Type-Options: nosniff`, and `Cache-Control: private, no-store` (individual endpoints such as conditional `ETag` reads can still override `Cache-Control` if desired, while sensitive JSON and auth responses default to non-cacheable).

**Build `docuflow-observability-health-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · import { randomUUID } from 'node:crypto';.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0367
import { randomUUID } from 'node:crypto';
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MetricsService } from './metrics.service.js';
import { RequestContextService } from './request-context.service.js';
import { StructuredLoggerService } from './structured-logger.service.js';

const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

function resolveRouteLabel(req: Request): string {
  const routePath =
    typeof req.route?.path === 'string' ? req.route.path : undefined;
  if (routePath) {
    return `${req.baseUrl ?? ''}${routePath}` || '/';
  }
  return 'unmatched';
}

@Injectable()
export class RequestObservabilityMiddleware implements NestMiddleware {
  constructor(
    private readonly context: RequestContextService,
    private readonly logger: StructuredLoggerService,
    private readonly metrics: MetricsService,
  ) {}

```

**Check this part.** import { randomUUID } from 'node:crypto'; import { Injectable, NestMiddleware } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-observability-health-0367-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-observability-health-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-observability-health-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · use(req: Request, res: Response, next: NextFunction): void {.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0367
  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.header('x-request-id');
    const requestId =
      incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    const startedAt = performance.now();

    res.setHeader('X-Request-ID', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    this.metrics.incrementInFlight();

    this.context.run({ requestId, startedAt }, () => {
      let finalized = false;

      const finalize = (aborted: boolean) => {
        if (finalized) return;
        finalized = true;
        this.metrics.decrementInFlight();

        const durationMs = Number((performance.now() - startedAt).toFixed(2));
        const route = resolveRouteLabel(req);
        const statusCode = aborted ? 499 : res.statusCode;

```

**Check this part.** use(req: Request, res: Response, next: NextFunction): void { const incoming = req.header('x-request-id'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · if (req.path !== '/metrics') {.** Add this immediately after the preceding part in `docuflow-observability-health-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0367
        if (req.path !== '/metrics') {
          this.metrics.observeHttpRequest(
            req.method,
            route,
            statusCode,
            durationMs,
          );
          const level = statusCode >= 500 ? 'error' : 'info';
          this.logger[level]('http.request.completed', {
            method: req.method,
            route,
            path: req.path,
            status: statusCode,
            durationMs,
            aborted,
          });
        }
      };

      res.on('finish', () => finalize(false));
      res.on('close', () => {
        if (!res.writableEnded) finalize(true);
      });

      next();
    });
  }
}
```

**Check this part.** if (req.path !== '/metrics') { this.metrics.observeHttpRequest( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-observability-health-0367" file="docuflow-observability-health-lab.mjs" title="Complete docuflow-observability-health-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import { randomUUID } from 'node:crypto';
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MetricsService } from './metrics.service.js';
import { RequestContextService } from './request-context.service.js';
import { StructuredLoggerService } from './structured-logger.service.js';

const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

function resolveRouteLabel(req: Request): string {
  const routePath =
    typeof req.route?.path === 'string' ? req.route.path : undefined;
  if (routePath) {
    return `${req.baseUrl ?? ''}${routePath}` || '/';
  }
  return 'unmatched';
}

@Injectable()
export class RequestObservabilityMiddleware implements NestMiddleware {
  constructor(
    private readonly context: RequestContextService,
    private readonly logger: StructuredLoggerService,
    private readonly metrics: MetricsService,
  ) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.header('x-request-id');
    const requestId =
      incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    const startedAt = performance.now();

    res.setHeader('X-Request-ID', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    this.metrics.incrementInFlight();

    this.context.run({ requestId, startedAt }, () => {
      let finalized = false;

      const finalize = (aborted: boolean) => {
        if (finalized) return;
        finalized = true;
        this.metrics.decrementInFlight();

        const durationMs = Number((performance.now() - startedAt).toFixed(2));
        const route = resolveRouteLabel(req);
        const statusCode = aborted ? 499 : res.statusCode;

        if (req.path !== '/metrics') {
          this.metrics.observeHttpRequest(
            req.method,
            route,
            statusCode,
            durationMs,
          );
          const level = statusCode >= 500 ? 'error' : 'info';
          this.logger[level]('http.request.completed', {
            method: req.method,
            route,
            path: req.path,
            status: statusCode,
            durationMs,
            aborted,
          });
        }
      };

      res.on('finish', () => finalize(false));
      res.on('close', () => {
        if (!res.writableEnded) finalize(true);
      });

      next();
    });
  }
}
```
::::
### 2. `src/observability/observability.module.ts`

Marking `ObservabilityModule` with `@Global()` allows `HealthModule`, `DocumentsModule`, `DatabaseModule`, and background workers to inject `StructuredLoggerService`, `RequestContextService`, and `MetricsService` cleanly without duplicating imports everywhere.

```ts
import { Global, Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller.js';
import { MetricsService } from './metrics.service.js';
import { RequestContextService } from './request-context.service.js';
import { RequestObservabilityMiddleware } from './request-observability.middleware.js';
import { StructuredLoggerService } from './structured-logger.service.js';

@Global()
@Module({
  controllers: [MetricsController],
  providers: [
    RequestContextService,
    StructuredLoggerService,
    MetricsService,
    RequestObservabilityMiddleware,
  ],
  exports: [
    RequestContextService,
    StructuredLoggerService,
    MetricsService,
    RequestObservabilityMiddleware,
  ],
})
export class ObservabilityModule {}
```

## Step 4: Upgrade `HealthController` to `/health/live` and `/health/ready`

Update `src/health/health.controller.ts` so:
- `GET /health/live` (and backward-compatible `GET /health`) executes **zero external I/O** and returns `200 OK` immediately.
- `GET /health/ready` checks PostgreSQL with a bounded timeout (`1500 ms` using a local timeout guard alongside PostgreSQL's pool timeouts) and returns `200 OK` with metrics snapshot when healthy, or throws `ServiceUnavailableException` (`503`) with structured error logging when PostgreSQL is unreachable or slow.

**Build `src/health/health.controller.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · ServiceUnavailableException,.** Add this immediately after the preceding part in `src/health/health.controller.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0485
import {
  Controller,
  Get,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { MetricsService } from '../observability/metrics.service.js';
import { StructuredLoggerService } from '../observability/structured-logger.service.js';

const READINESS_PROBE_TIMEOUT_MS = 1500;

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLoggerService,
  ) {}

  @Get()
  checkHealth() {
    return this.live();
  }

```

**Check this part.** ServiceUnavailableException, import { DatabaseService } from '../database/database.service.js'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-observability-health-0485-practice-1" type="testing-challenge" title="Verify the failure boundary in health.controller.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/health/health.controller.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · status: 'ok',.** Add this immediately after the preceding part in `src/health/health.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0485
  @Get('live')
  live() {
    return {
      status: 'ok',
      service: 'docuflow',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV ?? 'development',
    };
  }

  @Get('ready')
  async ready() {
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;

    try {
      await Promise.race([
        this.db.query('SELECT 1'),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Readiness probe timed out')),
            READINESS_PROBE_TIMEOUT_MS,
          );
        }),
      ]);

```

**Check this part.** uptimeSeconds: Math.floor(process.uptime()), timestamp: new Date().toISOString(), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · status: 'ready',.** Add this immediately after the preceding part in `src/health/health.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0485
      return {
        status: 'ready',
        checks: {
          database: {
            status: 'up',
            latencyMs: Number((performance.now() - start).toFixed(2)),
          },
        },
        ...this.metrics.getSnapshot(),
      };
    } catch (error) {
      this.logger.error('health.ready.failed', {
        dependency: 'postgresql',
        error,
      });
      throw new ServiceUnavailableException({
        status: 'not_ready',
        checks: { database: { status: 'down' } },
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
```

**Check this part.** latencyMs: Number((performance.now() - start).toFixed(2)), ...this.metrics.getSnapshot(), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-observability-health-0485" file="src/health/health.controller.ts" title="Complete health.controller.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import {
  Controller,
  Get,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { MetricsService } from '../observability/metrics.service.js';
import { StructuredLoggerService } from '../observability/structured-logger.service.js';

const READINESS_PROBE_TIMEOUT_MS = 1500;

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLoggerService,
  ) {}

  @Get()
  checkHealth() {
    return this.live();
  }

  @Get('live')
  live() {
    return {
      status: 'ok',
      service: 'docuflow',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV ?? 'development',
    };
  }

  @Get('ready')
  async ready() {
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;

    try {
      await Promise.race([
        this.db.query('SELECT 1'),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Readiness probe timed out')),
            READINESS_PROBE_TIMEOUT_MS,
          );
        }),
      ]);

      return {
        status: 'ready',
        checks: {
          database: {
            status: 'up',
            latencyMs: Number((performance.now() - start).toFixed(2)),
          },
        },
        ...this.metrics.getSnapshot(),
      };
    } catch (error) {
      this.logger.error('health.ready.failed', {
        dependency: 'postgresql',
        error,
      });
      throw new ServiceUnavailableException({
        status: 'not_ready',
        checks: { database: { status: 'down' } },
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
```
::::
> **Note:** In `src/health/health.module.ts`, ensure `DatabaseModule` is imported (if `DatabaseModule` is not already `@Global()`) so `DatabaseService` injects cleanly into `HealthController`.

## Step 5: Wire `ObservabilityModule` into `AppModule` and `main.ts`

Update `src/app.module.ts` to import `ObservabilityModule` and register `RequestObservabilityMiddleware` for all routes (`'*'`):

```ts
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { DatabaseModule } from './database/database.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { HealthModule } from './health/health.module.js';
import { ObservabilityModule } from './observability/observability.module.js';
import { RequestObservabilityMiddleware } from './observability/request-observability.middleware.js';

@Module({
  imports: [
    ObservabilityModule,
    DatabaseModule,
    HealthModule,
    DocumentsModule,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestObservabilityMiddleware).forRoutes('*');
  }
}
```

Ensure `src/main.ts` disables the `X-Powered-By` header (`app.disable('x-powered-by')`) so Express does not advertise its framework version. (In Lesson 73 we will extract shared runtime configuration into `src/runtime.ts` so both `main.ts` and integration tests share identical Express setup!)

## Step 6: Verify Manually with `curl`

Start your local stack (`docker compose up -d`) and build & run DocuFlow:

```bash
npm run build
DATABASE_URL=postgres://postgres:localonly@127.0.0.1:56432/docuflow npm start
```

In a second terminal, probe `/health/live`, `/health/ready`, and `/metrics`:

```bash
curl -i -H "X-Request-ID: smoke-probe-01" http://127.0.0.1:3000/health/ready
```

Expected response headers and body:

```http
HTTP/1.1 200 OK
X-Request-ID: smoke-probe-01
X-Content-Type-Options: nosniff
Cache-Control: private, no-store
Content-Type: application/json; charset=utf-8

{"status":"ready","checks":{"database":{"status":"up","latencyMs":1.42}},"requests":1,"errors":0,"inFlight":1,"totalMs":0}
```

Now scrape `/metrics`:

```bash
curl -s http://127.0.0.1:3000/metrics
```

Expected Prometheus exposition output:

```text
# HELP docuflow_http_requests_total Total HTTP requests handled by DocuFlow
# TYPE docuflow_http_requests_total counter
docuflow_http_requests_total{method="GET",route="/health/ready",status_class="2xx"} 1
# HELP docuflow_http_errors_total Total HTTP 5xx responses returned by DocuFlow
# TYPE docuflow_http_errors_total counter
docuflow_http_errors_total 0
# HELP docuflow_http_in_flight_requests Current number of active HTTP requests
# TYPE docuflow_http_in_flight_requests gauge
docuflow_http_in_flight_requests 1
# HELP docuflow_http_request_duration_seconds HTTP request latency histogram in seconds
# TYPE docuflow_http_request_duration_seconds histogram
docuflow_http_request_duration_seconds_bucket{le="0.005"} 1
...
docuflow_http_request_duration_seconds_bucket{le="+Inf"} 1
docuflow_http_request_duration_seconds_sum 0.001840
docuflow_http_request_duration_seconds_count 1
```

## Step 7: Write Automated Vitest + Supertest Verification Tests

Create `test/observability-health.spec.ts` (remembering our compiled-ESM pattern: importing from `../dist/...js`):

**Build `test/observability-health.spec.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · import 'reflect-metadata';.** Add this immediately after the preceding part in `test/observability-health.spec.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0652
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../dist/app.module.js';
import { DatabaseService } from '../dist/database/database.service.js';
import {
  StructuredLoggerService,
  type LogRecord,
} from '../dist/observability/structured-logger.service.js';

describe('Milestone 8A Part 1: Observability, Metrics, and Health Probes', () => {
  let app: NestExpressApplication;
  let db: DatabaseService;
  let logger: StructuredLoggerService;
  const capturedLogs: LogRecord[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.disable('x-powered-by');
    await app.init();

```

**Check this part.** import 'reflect-metadata'; import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-observability-health-0652-practice-1" type="testing-challenge" title="Verify the failure boundary in observability-health.spec.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/observability-health.spec.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · db = app.get(DatabaseService);.** Add this immediately after the preceding part in `test/observability-health.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0652
    db = app.get(DatabaseService);
    logger = app.get(StructuredLoggerService);
    logger.setSink((record) => capturedLogs.push(record));
  });

  afterAll(async () => {
    logger.setSink(null);
    await app.close();
  });

  it('propagates valid X-Request-ID, replaces invalid ones, and sets hardening headers', async () => {
    const valid = await request(app.getHttpServer())
      .get('/health/live')
      .set('X-Request-ID', 'client-trace-42')
      .expect(200);

    expect(valid.headers['x-request-id']).toBe('client-trace-42');
    expect(valid.headers['x-content-type-options']).toBe('nosniff');
    expect(valid.headers['cache-control']).toBe('private, no-store');
    expect(valid.headers['x-powered-by']).toBeUndefined();

    // Header containing CRLF / whitespace must be rejected and replaced with a fresh UUID
    const invalid = await request(app.getHttpServer())
      .get('/health/live')
      .set('X-Request-ID', 'bad id with spaces')
      .expect(200);

```

**Check this part.** db = app.get(DatabaseService); logger = app.get(StructuredLoggerService); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · expect(invalid.headers['x-request-id']).toMatch(.** Add this immediately after the preceding part in `test/observability-health.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0652
    expect(invalid.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it('correlates structured JSON access logs with requestId and redacts secrets', async () => {
    capturedLogs.length = 0;

    await request(app.getHttpServer())
      .get('/health/ready')
      .set('X-Request-ID', 'corr-check-99')
      .expect(200);

    const accessLog = capturedLogs.find(
      (entry) =>
        entry.event === 'http.request.completed' &&
        entry.requestId === 'corr-check-99',
    );
    expect(accessLog).toBeDefined();
    expect(accessLog?.status).toBe(200);
    expect(typeof accessLog?.durationMs).toBe('number');

```

**Check this part.** expect(invalid.headers['x-request-id']).toMatch( /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · Verify redaction directly.** Add this immediately after the preceding part in `test/observability-health.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0652
    // Verify redaction directly
    capturedLogs.length = 0;
    logger.info('security.redaction.test', {
      authorization: 'Bearer secret-token',
      nested: { signing_secret: 'whsec_12345', safeField: 'visible' },
    });
    expect(capturedLogs[0].authorization).toBe('[REDACTED]');
    expect(
      (capturedLogs[0].nested as Record<string, unknown>).signing_secret,
    ).toBe('[REDACTED]');
    expect(
      (capturedLogs[0].nested as Record<string, unknown>).safeField,
    ).toBe('visible');
  });

  it('exposes Prometheus-format counters and histogram buckets on GET /metrics', async () => {
    await request(app.getHttpServer()).get('/health/live').expect(200);

    const res = await request(app.getHttpServer())
      .get('/metrics')
      .expect(200);

```

**Check this part.** Verify redaction directly logger.info('security.redaction.test', { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-observability-health-0652-practice-2" type="testing-challenge" title="Verify the failure boundary in observability-health.spec.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/observability-health.spec.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · expect(res.headers['content-type']).toContain('text/plain');.** Add this immediately after the preceding part in `test/observability-health.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0652
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('# TYPE docuflow_http_requests_total counter');
    expect(res.text).toContain(
      'docuflow_http_requests_total{method="GET",route="/health/live",status_class="2xx"}',
    );
    expect(res.text).toContain(
      '# TYPE docuflow_http_request_duration_seconds histogram',
    );
    expect(res.text).toContain(
      'docuflow_http_request_duration_seconds_bucket{le="+Inf"}',
    );
  });

  it('keeps /health/live returning 200 while /health/ready fails with 503 when PostgreSQL is down', async () => {
    const querySpy = vi
      .spyOn(db, 'query')
      .mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:56432'));

    try {
      await request(app.getHttpServer()).get('/health/live').expect(200);

      const readyRes = await request(app.getHttpServer())
        .get('/health/ready')
        .expect(503);

```

**Check this part.** expect(res.headers['content-type']).toContain('text/plain'); expect(res.text).toContain('# TYPE docuflow_http_requests_total counter'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · expect(readyRes.body.status).toBe('not_ready');.** Add this immediately after the preceding part in `test/observability-health.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-observability-health-0652
      expect(readyRes.body.status).toBe('not_ready');
      expect(readyRes.body.checks.database.status).toBe('down');
    } finally {
      querySpy.mockRestore();
    }
  });
});
```

**Check this part.** expect(readyRes.body.status).toBe('not_ready'); expect(readyRes.body.checks.database.status).toBe('down'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-observability-health-0652" file="test/observability-health.spec.ts" title="Complete observability-health.spec.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../dist/app.module.js';
import { DatabaseService } from '../dist/database/database.service.js';
import {
  StructuredLoggerService,
  type LogRecord,
} from '../dist/observability/structured-logger.service.js';

describe('Milestone 8A Part 1: Observability, Metrics, and Health Probes', () => {
  let app: NestExpressApplication;
  let db: DatabaseService;
  let logger: StructuredLoggerService;
  const capturedLogs: LogRecord[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.disable('x-powered-by');
    await app.init();

    db = app.get(DatabaseService);
    logger = app.get(StructuredLoggerService);
    logger.setSink((record) => capturedLogs.push(record));
  });

  afterAll(async () => {
    logger.setSink(null);
    await app.close();
  });

  it('propagates valid X-Request-ID, replaces invalid ones, and sets hardening headers', async () => {
    const valid = await request(app.getHttpServer())
      .get('/health/live')
      .set('X-Request-ID', 'client-trace-42')
      .expect(200);

    expect(valid.headers['x-request-id']).toBe('client-trace-42');
    expect(valid.headers['x-content-type-options']).toBe('nosniff');
    expect(valid.headers['cache-control']).toBe('private, no-store');
    expect(valid.headers['x-powered-by']).toBeUndefined();

    // Header containing CRLF / whitespace must be rejected and replaced with a fresh UUID
    const invalid = await request(app.getHttpServer())
      .get('/health/live')
      .set('X-Request-ID', 'bad id with spaces')
      .expect(200);

    expect(invalid.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it('correlates structured JSON access logs with requestId and redacts secrets', async () => {
    capturedLogs.length = 0;

    await request(app.getHttpServer())
      .get('/health/ready')
      .set('X-Request-ID', 'corr-check-99')
      .expect(200);

    const accessLog = capturedLogs.find(
      (entry) =>
        entry.event === 'http.request.completed' &&
        entry.requestId === 'corr-check-99',
    );
    expect(accessLog).toBeDefined();
    expect(accessLog?.status).toBe(200);
    expect(typeof accessLog?.durationMs).toBe('number');

    // Verify redaction directly
    capturedLogs.length = 0;
    logger.info('security.redaction.test', {
      authorization: 'Bearer secret-token',
      nested: { signing_secret: 'whsec_12345', safeField: 'visible' },
    });
    expect(capturedLogs[0].authorization).toBe('[REDACTED]');
    expect(
      (capturedLogs[0].nested as Record<string, unknown>).signing_secret,
    ).toBe('[REDACTED]');
    expect(
      (capturedLogs[0].nested as Record<string, unknown>).safeField,
    ).toBe('visible');
  });

  it('exposes Prometheus-format counters and histogram buckets on GET /metrics', async () => {
    await request(app.getHttpServer()).get('/health/live').expect(200);

    const res = await request(app.getHttpServer())
      .get('/metrics')
      .expect(200);

    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('# TYPE docuflow_http_requests_total counter');
    expect(res.text).toContain(
      'docuflow_http_requests_total{method="GET",route="/health/live",status_class="2xx"}',
    );
    expect(res.text).toContain(
      '# TYPE docuflow_http_request_duration_seconds histogram',
    );
    expect(res.text).toContain(
      'docuflow_http_request_duration_seconds_bucket{le="+Inf"}',
    );
  });

  it('keeps /health/live returning 200 while /health/ready fails with 503 when PostgreSQL is down', async () => {
    const querySpy = vi
      .spyOn(db, 'query')
      .mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:56432'));

    try {
      await request(app.getHttpServer()).get('/health/live').expect(200);

      const readyRes = await request(app.getHttpServer())
        .get('/health/ready')
        .expect(503);

      expect(readyRes.body.status).toBe('not_ready');
      expect(readyRes.body.checks.database.status).toBe('down');
    } finally {
      querySpy.mockRestore();
    }
  });
});
```
::::
Run the test suite:

```bash
npm test
```

## Troubleshooting and Debugging Guide

- **`RequestContextService` returns `null` inside a NestJS Guard or Pipe**: Ensure `RequestObservabilityMiddleware` is registered in `AppModule.configure()` (Express middleware runs **before** NestJS Guards, Interceptors, Pipes, and Controllers in the request lifecycle).
- **Supertest shows `route="unmatched"` for valid routes**: In NestJS 12 + Express 5, `req.route?.path` is only populated **after** Express matches the controller handler. Always read `req.route?.path` inside `res.on('finish')`, never before `next()`.
- **`/health/ready` hangs for 30 seconds in tests**: Verify your `DatabaseService` pool configures `connectionTimeoutMillis: 2000` and that `HealthController.ready()` clears `timer` in `finally` so no dangling timer keeps Vitest alive.

## Independent Implementation Challenges & Acceptance Criteria

1. **Challenge 1 — Correlate worker logs**: Inside `IngestionWorkerService`, wrap each claimed document job tick in `this.requestContext.run({ requestId: `job-${doc.id}`, startedAt: performance.now() }, ...)` so every log emitted during PDF extraction carries a structured correlation ID.
2. **Challenge 2 — Database error metrics**: Add a `docuflow_db_errors_total` counter to `MetricsService` and increment it whenever `DatabaseService.query()` catches an error.

### Acceptance Criteria Checklist

- [ ] `GET /health/live` returns `200 OK` without querying PostgreSQL or Redis.
- [ ] `GET /health/ready` queries PostgreSQL with a bounded timeout (`<= 1500 ms`), returns `200 OK` when healthy, and returns `503 Service Unavailable` when PostgreSQL fails.
- [ ] Every HTTP response includes `X-Request-ID`, `X-Content-Type-Options: nosniff`, and `Cache-Control: private, no-store`, and omits `X-Powered-By`.
- [ ] Valid incoming `X-Request-ID` headers are propagated across `AsyncLocalStorage` into structured JSON logs; invalid headers are replaced with a fresh UUID.
- [ ] Sensitive keys (`authorization`, `password`, `secret`, `token`, `cookie`) are recursively redacted to `"[REDACTED]"` in all structured logs.
- [ ] `GET /metrics` serves valid Prometheus exposition text with low-cardinality normalized route labels, error counters, in-flight gauge, and cumulative latency histogram buckets.
- [ ] `npm test` builds TypeScript cleanly and passes all observability and health probe tests.

## References and Further Reading

- [Node.js Documentation: `AsyncLocalStorage`](https://nodejs.org/api/async_context.html)
- [Prometheus Exposition Formats](https://prometheus.io/docs/instrumenting/exposition_formats/)
- [NestJS Middleware Documentation](https://docs.nestjs.com/middleware)
- [OWASP HTTP Response Headers Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html)
