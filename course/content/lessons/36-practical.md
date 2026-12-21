## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 34 — Practical](/lesson/34-practical), you centralized all of **DocuFlow**'s settings into a fail-fast `AppConfigService`—including `cfg.nodeEnv` and `cfg.logLevel`. And back in [Lesson 20 — Practical](/lesson/20-practical), you added `X-Request-ID` middleware so every request gets a correlation ID.

Right now, though, if DocuFlow slows down or starts returning `500` errors, NestJS's default console logger only prints plain text lines—no `requestId`, no `workspaceId`, no `traceId`, and no live counters or latency graphs. You'd be flying blind trying to answer *"which company hit these 500s?"* or *"was PostgreSQL or BullMQ the slow part?"*

In [Lesson 35 — Concepts](/lesson/35-concepts), Sriniously introduced the **three pillars of observability**: **Logs**, **Metrics**, and **Traces**. Today, we will wire all three into DocuFlow step by step:

1. **Structured Logging (`nestjs-pino`):** Pretty, colorized `DEBUG` logs while developing locally, and fast single-line JSON `INFO` logs in production—with automatic secret redaction and Lesson 20's `X-Request-ID` attached.
2. **Prometheus Metrics (`prom-client`):** A `GET /metrics` endpoint tracking HTTP request counts, latency histograms, Node.js runtime health (memory, event loop), and DocuFlow's own business counter (`docuflow_documents_ingested_total`).
3. **Distributed Tracing (OpenTelemetry):** Automatic HTTP/DB/Redis tracing plus a custom span around `DocumentsService.createDocument()`, linking `traceId` + `spanId` right inside every JSON log line!

---

## Plain-English Primer: 4 Observability Concepts Made Simple

Before we touch code, here is what each new tool actually does in plain English:

1. **Structured Logging (`nestjs-pino`):** Instead of `console.log("User created doc 123")` (hard for machines to search), Pino outputs JSON objects like `{"event":"document.created","documentId":"doc_123","workspaceId":"acme","traceId":"..."}`. In local dev, `pino-pretty` formats that JSON nicely with colors so your eyes stay happy!
2. **`AsyncLocalStorage` (Why logs automatically know the `requestId`):** NestJS services are shared across many simultaneous requests. Under the hood, `nestjs-pino` uses Node's `AsyncLocalStorage`—like an invisible backpack carried through every `await` in a request—so calling `this.logger.log(...)` anywhere automatically stamps that request's `requestId`, `traceId`, and `workspaceId`.
3. **Prometheus Metrics & Cardinality Safety (`prom-client`):** Metrics are lightweight numbers scraped every few seconds (e.g., *how many `POST` requests returned `201`?*). **Crucial beginner rule:** Always label metrics by the *route template* (`/api/v1/workspaces/:workspaceId/documents/:id`), **never** by raw IDs (`/documents/doc_999`), or millions of unique labels will blow up Prometheus's memory!
4. **OpenTelemetry (`@opentelemetry/sdk-node`) Loading First:** OpenTelemetry automatically times HTTP, PostgreSQL (`pg`), and Redis (`ioredis`) calls by wrapping those libraries when Node first imports them. That's why we import `./observability/tracing` on **line 1** of `src/main.ts`—before `AppModule` loads!

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Logger Techniques](https://docs.nestjs.com/techniques/logger) (`bufferLogs: true` + `app.useLogger()`), [OpenTelemetry JS for Node.js](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/), and the [Pino Redaction Guide](https://getpino.io/#/docs/redaction).

---

## Requirements & Expected Behavior

By the end of this lesson, DocuFlow's observability layer will deliver five things:

1. **Environment-Driven Logging (via Lesson 34's `AppConfigService`):**
   - `NODE_ENV=development`: colorized pretty output (`pino-pretty`) at `LOG_LEVEL=debug`.
   - `NODE_ENV=production`: single-line JSON at `LOG_LEVEL=info` (zero `pino-pretty` overhead).
   - Sensitive headers/fields (`req.headers.authorization`, `req.headers["x-api-key"]`, `req.headers.cookie`, `*.password`, `*.jwtSecret`) are always masked as `***REDACTED***`.
2. **Automatic Log–Trace–Request Correlation:** Every log emitted during an HTTP request automatically includes `requestId` (from Lesson 20's `X-Request-ID`), `traceId`, `spanId`, and (when present) `workspaceId` and `userId`.
3. **Structured Business Event Logs:** Creating a document logs a clean `INFO` event (`event: 'document.created'`, `documentId`, `workspaceId`, `mimeType`).
4. **Prometheus Endpoint (`GET /metrics`):** Exports Node.js runtime metrics plus `http_requests_total`, `http_request_duration_seconds` (histogram), and `docuflow_documents_ingested_total` (counter).
5. **OpenTelemetry Spans:** Incoming HTTP requests create a root span, and `DocumentsService.createDocument()` wraps DB save + queue enqueue in a named child span (`documents.create`) with non-PII attributes and error recording.

---

## Step-by-Step Implementation Guidance

### Step 1 — Install the Observability Packages

```bash
npm install nestjs-pino pino-http prom-client \
  @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node @opentelemetry/api
npm install -D pino-pretty
```

### Step 2 — Bootstrap OpenTelemetry First (`src/observability/tracing.ts`)

Create `src/observability/tracing.ts`. It stays vendor-neutral and prints spans to your terminal when `OTEL_CONSOLE_EXPORT=true`:

```typescript
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { ConsoleSpanExporter } from '@opentelemetry/sdk-trace-node';

export const otelSdk = new NodeSDK({
  serviceName: 'docuflow-api',
  traceExporter:
    process.env.OTEL_CONSOLE_EXPORT === 'true' ? new ConsoleSpanExporter() : undefined,
  instrumentations: [
    getNodeAutoInstrumentations({
      // Turn off noisy filesystem spans during local development
      '@opentelemetry/instrumentation-fs': { enabled: false },
    }),
  ],
});

otelSdk.start();
```

Now add `import './observability/tracing';` as **line 1** of `src/main.ts` (above every other import!).

### Step 3 — Worked Example: Wire `nestjs-pino` with Trace Correlation & Redaction

Create `src/observability/observability.module.ts`. Let's walk through this module line by line:

```typescript
import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { trace } from '@opentelemetry/api';
import { AppConfigService } from '../config/app-config.service';
import { MetricsService } from './metrics.service';
import { MetricsController } from './metrics.controller';

@Module({
  imports: [
    LoggerModule.forRootAsync({
      inject: [AppConfigService],
      useFactory: (cfg: AppConfigService) => ({
        pinoHttp: {
          level: cfg.logLevel,
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers["x-api-key"]',
              'req.headers.cookie',
              '*.password',
              '*.jwtSecret',
            ],
            censor: '***REDACTED***',
          },
          // Stamp the active OpenTelemetry traceId and spanId onto every log line
          mixin() {
            const span = trace.getActiveSpan();
            if (!span) return {};
            const ctx = span.spanContext();
            return { traceId: ctx.traceId, spanId: ctx.spanId };
          },
          // Stamp Lesson 20's X-Request-ID and tenant/user context onto request logs
          customProps: (req: any) => ({
            requestId: req.id ?? req.headers['x-request-id'],
            workspaceId: req.params?.workspaceId,
            userId: req.user?.id,
          }),
          transport:
            cfg.nodeEnv === 'development'
              ? { target: 'pino-pretty', options: { colorize: true, singleLine: true } }
              : undefined,
        },
      }),
    }),
  ],
  controllers: [MetricsController],
  providers: [MetricsService],
  exports: [MetricsService],
})
export class ObservabilityModule {}
```

**Line-by-Line Walkthrough:**
- **`inject: [AppConfigService]`:** Uses Lesson 34's validated `cfg.logLevel` and `cfg.nodeEnv`—no scattered `process.env` reads!
- **`redact.paths`:** Tells Pino to automatically replace tokens, API keys, cookies, and passwords with `***REDACTED***` *before* writing anything to stdout.
- **`mixin()`:** Runs on every log call, asks OpenTelemetry for the active span, and injects `traceId` and `spanId` into the JSON log.
- **`customProps(req)`:** Attaches Lesson 20's `X-Request-ID`, `workspaceId`, and `userId` so every log line is filterable by tenant and request.
- **`transport`:** Turns on pretty colors only in `development`, leaving `production` as blazing-fast raw JSON.

In `src/main.ts`, tell NestJS to buffer startup logs and route all Nest logs through Pino:

```typescript
import { Logger } from 'nestjs-pino';

const app = await NestFactory.create(AppModule, { bufferLogs: true });
app.useLogger(app.get(Logger));
```

### Step 4 — Now Your Turn: Add Prometheus Metrics & Custom Spans

Using the exact same clean module structure, finish the remaining two pillars:

1. **Create `src/observability/metrics.service.ts`:**
   - Create a `prom-client` `Registry` and call `collectDefaultMetrics({ register: this.registry, prefix: 'docuflow_node_' })` inside `onModuleInit()`.
   - Define three metrics on that registry:
     - `http_requests_total` (`Counter`, labels: `['method', 'route', 'status_code']`)
     - `http_request_duration_seconds` (`Histogram`, labels: `['method', 'route', 'status_code']`, buckets: `[0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]`)
     - `docuflow_documents_ingested_total` (`Counter`, labels: `['mime_type', 'status']`)
2. **Create `MetricsController` (`GET /metrics`) and a global `MetricsInterceptor`:**
   - `GET /metrics` sets `Content-Type` to `this.metrics.registry.contentType` and returns `await this.metrics.registry.metrics()`.
   - `MetricsInterceptor` records request start time (`process.hrtime.bigint()`) and, inside RxJS's `finalize()`, increments `httpRequestsTotal` and observes `httpRequestDurationSeconds`.
   - **Remember cardinality safety:** Use `req.route?.path ?? 'unmatched'` for the `route` label—never `req.originalUrl`!
3. **Add a custom OpenTelemetry span & business log in `DocumentsService.createDocument()`:**
   - Grab a tracer with `const tracer = trace.getTracer('docuflow.documents');`.
   - Wrap DB persistence + queue enqueue inside `tracer.startActiveSpan('documents.create', async (span) => { ... })`.
   - Set non-PII attributes (`docuflow.workspace_id`, `docuflow.mime_type`), increment `documentsIngestedTotal`, and log `{ event: 'document.created', documentId: doc.id, workspaceId, mimeType: doc.mimeType }`.
   - On error, call `span.recordException(err)`, `span.setStatus({ code: SpanStatusCode.ERROR })`, log `document.create_failed`, and rethrow. Always call `span.end()` in `finally`.

---

## Exercises & Independent Challenges

### Exercise 1 — Prove Your Metrics Are Cardinality-Safe
Send 5 requests to 5 different document IDs (`GET /api/v1/workspaces/ws-1/documents/doc-1` through `doc-5`), then inspect `GET /metrics`.
- Verify `http_requests_total` groups all 5 requests under **one** `route="/api/v1/workspaces/:workspaceId/documents/:id"` label instead of creating 5 separate time series.
- Add a 2-line comment inside `MetricsInterceptor` explaining in your own words why raw UUIDs in Prometheus labels can crash a monitoring server.

### Exercise 2 — Connect All Three Pillars on One Failure
Trigger a controlled error (for example, send an invalid workspace/auth token or hit a failing route) while running with `NODE_ENV=production OTEL_CONSOLE_EXPORT=true`. Find and match:
1. The incremented error counter in `GET /metrics` (**Metric**),
2. The single JSON error log line showing `requestId`, `traceId`, and `spanId` (**Log**), and
3. The matching `traceId` in the OpenTelemetry console span output (**Trace**).

---

## Testing & Verification Instructions

```bash
# 1. Local dev mode — expect colorized, human-friendly DEBUG logs
NODE_ENV=development npm run start:dev

# 2. Production mode + OTel console spans — expect single-line JSON logs
NODE_ENV=production OTEL_CONSOLE_EXPORT=true npm run start:prod

# 3. Verify secret redaction + requestId/traceId correlation
curl -H "Authorization: Bearer super-secret-token" \
     -H "X-Request-ID: req-demo-001" \
     http://localhost:3000/api/v1/workspaces/acme/documents
# Check stdout JSON:
#   - authorization MUST be "***REDACTED***"
#   - requestId MUST be "req-demo-001"
#   - traceId and spanId MUST be populated

# 4. Inspect Prometheus metrics
curl -s http://localhost:3000/metrics | grep -E "http_requests_total|http_request_duration_seconds|docuflow_documents_ingested_total|docuflow_node_process_resident_memory"
```

---

## Acceptance Criteria

- [ ] `nestjs-pino` logs colorized pretty output in `development` and single-line JSON in `production`, driven by Lesson 34's `AppConfigService`.
- [ ] `Authorization`, `X-API-Key`, and `Cookie` headers are automatically redacted as `***REDACTED***`.
- [ ] Every request log includes `requestId`, `traceId`, `spanId`, and `workspaceId` (when present).
- [ ] `GET /metrics` returns valid Prometheus metrics including `http_requests_total`, `http_request_duration_seconds`, `docuflow_documents_ingested_total`, and Node.js runtime metrics with no high-cardinality ID labels.
- [ ] `DocumentsService.createDocument()` emits a named OpenTelemetry span (`documents.create`) and a structured `document.created` business log.
- [ ] Both exercises (cardinality-safety check and 3-pillar failure correlation) are verified.
- [ ] I skimmed [NestJS Logger Techniques](https://docs.nestjs.com/techniques/logger) and [OpenTelemetry JS](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/) and committed my work.
