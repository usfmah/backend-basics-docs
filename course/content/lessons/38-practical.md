## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 36 — Practical](/lesson/36-practical), you gave **DocuFlow** full X-ray vision with `nestjs-pino` structured logs, Prometheus `/metrics`, and OpenTelemetry traces.

Now imagine what happens when you deploy a new version of DocuFlow—or simply press `Ctrl+C` in your terminal—right while a user is uploading a PDF to PostgreSQL (Lesson 24) and a BullMQ worker (Lesson 28) is halfway through extracting text. Without graceful shutdown, Node.js slams the door shut immediately: the user gets a broken connection, the background job is stranded in `PROCESSING`, and PostgreSQL is left holding dead connections!

In [Lesson 37 — Concepts](/lesson/37-concepts), Sriniously explained how production servers close up shop politely—like a restaurant flipping the door sign to *"Closed"* while letting seated guests finish their meal. Today, we will build that exact **Graceful Shutdown Lifecycle** in DocuFlow:

1. Turn on NestJS's shutdown hooks (`app.enableShutdownHooks()`) so `SIGTERM` (Docker/Kubernetes) and `SIGINT` (`Ctrl+C`) run the exact same clean sequence.
2. Make `GET /health/ready` immediately flip to **`503 Service Unavailable`** when shutdown begins so load balancers stop sending new traffic.
3. Cleanly drain in-flight HTTP requests, finish active **BullMQ** jobs (Lesson 28), close **Redis** (Lesson 26), **Elasticsearch** (Lesson 30), and **PostgreSQL** (Lesson 24) in **reverse order**, and flush **OpenTelemetry** spans (Lesson 36).
4. Add a configurable **hard shutdown timeout** (`SHUTDOWN_TIMEOUT_MS`, default `25000` ms) so a stuck dependency can never hang a deployment forever.

---

## Plain-English Primer: Signals & NestJS Lifecycle Hooks

Before writing code, here are the 4 concepts you'll use today in plain English:

1. **`SIGINT` vs. `SIGTERM` vs. `SIGKILL`:**
   - `SIGINT` is sent when you press `Ctrl+C` locally.
   - `SIGTERM` is the polite *"please shut down"* tap on the shoulder sent by Docker or Kubernetes during deploys.
   - `SIGKILL` is pulling the power plug—no app can catch it. That's why we finish cleanly on `SIGTERM`/`SIGINT` *before* the platform gives up and sends `SIGKILL`!
2. **`app.enableShutdownHooks()`:** By default, NestJS ignores OS shutdown signals. Calling this one line in `src/main.ts` tells NestJS to listen for `SIGTERM` and `SIGINT` and automatically run `app.close()`.
3. **NestJS's Shutdown Order:** When `app.close()` runs, NestJS steps through your providers in a predictable order:
   - `beforeApplicationShutdown(signal)` — flip your readiness probe to `503` so no new traffic arrives.
   - `httpServer.close()` — stop accepting new TCP connections while letting active HTTP requests finish.
   - `onModuleDestroy()` — `@nestjs/bullmq` closes its workers here (stops picking up new jobs, waits for active jobs to finish).
   - `onApplicationShutdown(signal)` — close PostgreSQL, Redis, Elasticsearch, and flush OpenTelemetry last!
4. **Why `timer.unref()` Matters for Our Safety Timeout:** We'll set a fallback `setTimeout(..., SHUTDOWN_TIMEOUT_MS)` that forces `process.exit(1)` if teardown hangs. Calling `timer.unref()` tells Node.js: *"Don't stay awake just waiting for this timer—if everything else finishes in 1 second, exit right away with code 0!"*

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Lifecycle Events](https://docs.nestjs.com/fundamentals/lifecycle-events) (especially the lifecycle sequence diagram), [BullMQ: Gracefully Shut Down Workers](https://docs.bullmq.io/guide/going-to-production#gracefully-shut-down-workers), and [Node.js Process Signal Events](https://nodejs.org/api/process.html#signal-events).

---

## Requirements & Expected Behavior

By the end of this lesson, DocuFlow's shutdown flow will satisfy five clear requirements:

1. **Identical `SIGTERM` & `SIGINT` Handling:** Both `Ctrl+C` and `kill -SIGTERM <pid>` run the exact same NestJS shutdown lifecycle.
2. **Readiness Probe Draining:**
   - `GET /health/live` keeps returning `200 OK` while the process is alive.
   - `GET /health/ready` returns `200 OK` normally, and immediately returns **`503 Service Unavailable`** (`{ status: 'shutting_down' }`) once shutdown begins.
3. **Reverse-Order Teardown Sequence:**
   - Flip readiness to `503` -> drain in-flight HTTP requests -> drain BullMQ workers -> close Redis, Elasticsearch, and PostgreSQL -> flush OpenTelemetry spans (`otelSdk.shutdown()`).
4. **Hard Shutdown Timeout Guard:** `SHUTDOWN_TIMEOUT_MS` (default `25000`, validated in Lesson 34's `env.schema.ts`) logs a `FATAL` event and runs `process.exit(1)` if cleanup gets stuck past the budget.
5. **Zero Dropped In-Flight Work:** A 3–4 second HTTP request started *before* `SIGTERM` finishes with `200 OK`, while any new request sent *after* `SIGTERM` is rejected.

```mermaid
sequenceDiagram
    participant OS as OS / Kubernetes
    participant Nest as NestJS App
    participant Ready as HealthStateService
    participant Worker as BullMQ Worker
    participant DB as TypeORM / Redis / OTel

    OS->>Nest: SIGTERM / SIGINT
    Nest->>Ready: beforeApplicationShutdown() -> markShuttingDown()
    Note over Ready: GET /health/ready now returns 503
    Nest->>Nest: httpServer.close() (finish in-flight HTTP requests)
    Nest->>Worker: onModuleDestroy() -> worker.close() (finish active jobs)
    Nest->>DB: onApplicationShutdown() -> close Redis, ES, Postgres, flush OTel
    Nest-->>OS: Exit code 0
```

---

## Step-by-Step Implementation Guidance

### Step 1 — Add `SHUTDOWN_TIMEOUT_MS` to Your Lesson 34 Config Schema

Open `src/config/env.schema.ts` and add one line inside `envSchema`:

```typescript
SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(25_000),
```

Then expose `get shutdownTimeoutMs()` on `AppConfigService` (`src/config/app-config.service.ts`).

### Step 2 — Worked Example: Track Shutdown State (`src/health/health-state.service.ts`)

Create `src/health/health-state.service.ts`. Let's read through how cleanly a NestJS provider hooks into shutdown:

```typescript
import { Injectable, BeforeApplicationShutdown, Logger } from '@nestjs/common';

@Injectable()
export class HealthStateService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(HealthStateService.name);
  private shuttingDown = false;

  isReady(): boolean {
    return !this.shuttingDown;
  }

  beforeApplicationShutdown(signal?: string) {
    this.shuttingDown = true;
    this.logger.warn({
      event: 'shutdown.readiness_disabled',
      signal,
      message: 'Marked instance unready (503) to drain load balancer traffic',
    });
  }
}
```

**Line-by-Line Walkthrough:**
- **`implements BeforeApplicationShutdown`:** Tells TypeScript (and NestJS) this service wants to be notified as soon as a shutdown signal arrives.
- **`this.shuttingDown = true`:** Immediately flips `isReady()` to `false` so `GET /health/ready` starts returning `503`.
- **`this.logger.warn(...)`:** Uses Lesson 36's structured Pino logger so your deploy logs show the exact timestamp when draining began!

### Step 3 — Worked Example: Coordinate Reverse-Order Teardown (`src/lifecycle/shutdown.service.ts`)

Create `src/lifecycle/shutdown.service.ts` to close PostgreSQL and flush OpenTelemetry *after* HTTP requests and BullMQ workers have drained:

```typescript
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { otelSdk } from '../observability/tracing';

@Injectable()
export class ShutdownCoordinator implements OnApplicationShutdown {
  private readonly logger = new Logger(ShutdownCoordinator.name);

  constructor(private readonly dataSource: DataSource) {}

  async onApplicationShutdown(signal?: string) {
    this.logger.log({ event: 'shutdown.teardown_started', signal });

    // BullMQ (@nestjs/bullmq) closes its workers during onModuleDestroy before this runs.
    // Close any custom Redis/Elasticsearch clients here too, then close PostgreSQL:
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
      this.logger.log({ event: 'shutdown.postgres_closed' });
    }

    // Flush buffered OpenTelemetry spans last so shutdown traces aren't lost
    await otelSdk.shutdown();
    this.logger.log({ event: 'shutdown.complete', signal });
  }
}
```

### Step 4 — Now Your Turn: Wire `HealthController` & `src/main.ts`

1. **Update `src/health/health.controller.ts` (from Lesson 32):**
   - Inject `HealthStateService`.
   - Keep `GET /health/live` returning `200 { status: 'ok' }`.
   - At the very top of `GET /health/ready`, check `if (!this.healthState.isReady()) throw new ServiceUnavailableException({ status: 'shutting_down' });` before running your Postgres/Redis/Elasticsearch pings.
2. **Register `HealthStateService` and `ShutdownCoordinator`** in your `HealthModule` / `AppModule`.
3. **Enable shutdown hooks + the hard timeout guard in `src/main.ts`:**
   ```typescript
   app.enableShutdownHooks();

   const cfg = app.get(AppConfigService);
   const logger = app.get(Logger);

   const armForceExitTimer = (signal: string) => {
     logger.warn({ event: 'shutdown.signal_received', signal, timeoutMs: cfg.shutdownTimeoutMs });
     const timer = setTimeout(() => {
       logger.fatal({
         event: 'shutdown.timeout_exceeded',
         signal,
         timeoutMs: cfg.shutdownTimeoutMs,
       });
       process.exit(1);
     }, cfg.shutdownTimeoutMs);
     timer.unref(); // Don't block a clean exit if teardown finishes early!
   };

   process.once('SIGTERM', () => armForceExitTimer('SIGTERM'));
   process.once('SIGINT', () => armForceExitTimer('SIGINT'));
   ```
   *(Double-check any custom Redis or Elasticsearch client you created in Lessons 26/30 also closes cleanly in `onApplicationShutdown`.)*

---

## Exercises & Independent Challenges

### Exercise 1 — Watch In-Flight HTTP Draining With Your Own Eyes
Temporarily add a dev-only route (guarded by `cfg.nodeEnv === 'development'`) `GET /debug/slow?ms=4000` that waits 4 seconds and returns `{ completed: true }`.
1. Start DocuFlow and run `curl -i http://localhost:3000/debug/slow?ms=4000` in Terminal A.
2. One second later, press `Ctrl+C` (or send `kill -SIGTERM <pid>`) in Terminal B.
3. Watch Terminal A—verify it **still finishes with `200 OK { "completed": true }`** and that DocuFlow only closes PostgreSQL and exits *after* the request completes!

### Exercise 2 — Prove the Hard Timeout Guard Works
Temporarily start DocuFlow with `SHUTDOWN_TIMEOUT_MS=2000`, trigger `GET /debug/slow?ms=10000`, and send `SIGTERM`.
- Verify DocuFlow logs `shutdown.timeout_exceeded` after 2 seconds and exits with exit code `1` instead of hanging forever.
- Remove the temporary `/debug/slow` endpoint once you've verified both exercises!

---

## Testing & Verification Instructions

```bash
# Terminal 1: Start DocuFlow
npm run start:dev

# Terminal 2: Verify readiness is healthy before shutdown
curl -i http://localhost:3000/health/ready
# Expected: HTTP/1.1 200 OK

# Terminal 2: Kick off a document ingestion job + slow request, then send SIGTERM
kill -SIGTERM $(pgrep -f "node.*dist/main")

# Inspect Terminal 1 logs — verify this exact reverse-order sequence:
# 1. shutdown.signal_received (SIGTERM)
# 2. shutdown.readiness_disabled (GET /health/ready now returns 503)
# 3. In-flight HTTP request & active BullMQ job finish cleanly
# 4. shutdown.postgres_closed
# 5. shutdown.complete -> clean exit (code 0)
```

---

## Acceptance Criteria

- [ ] `app.enableShutdownHooks()` is enabled in `src/main.ts` so `SIGTERM` and `SIGINT` run the exact same shutdown sequence.
- [ ] `GET /health/live` returns `200` and `GET /health/ready` immediately returns `503 Service Unavailable` once shutdown starts.
- [ ] In-flight HTTP requests and active BullMQ jobs finish cleanly before Redis, Elasticsearch, PostgreSQL (`DataSource.destroy()`), and OpenTelemetry (`otelSdk.shutdown()`) close.
- [ ] `SHUTDOWN_TIMEOUT_MS` is validated in `env.schema.ts` and triggers a `FATAL` log + `process.exit(1)` if teardown exceeds the budget.
- [ ] Both exercises (in-flight draining proof and hard timeout proof) are verified, and the temporary `/debug/slow` route is removed.
- [ ] I skimmed [NestJS Lifecycle Events](https://docs.nestjs.com/fundamentals/lifecycle-events) and [BullMQ Graceful Shutdown](https://docs.bullmq.io/guide/going-to-production#gracefully-shut-down-workers) and committed my work.
