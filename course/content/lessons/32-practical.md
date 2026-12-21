## What We Are Building in This Lesson & Why

**Where We Left Off:** Across Lessons 24–30, you transformed DocuFlow into a real multi-service backend powered by **PostgreSQL**, **Redis**, **BullMQ**, and **Elasticsearch**! That is a huge accomplishment—but right now, DocuFlow still has two fragile spots that would hurt in production:

1. **Messy, leaky error responses:** If PostgreSQL rejects a duplicate workspace slug (`23505`), if a client sends a malformed UUID (`22P02`), or if an unexpected bug throws a runtime error, NestJS either returns inconsistent defaults or leaks internal database details.
2. **A fake health check:** Right now `GET /health` just returns `{ status: "ok" }` without ever checking whether PostgreSQL, Redis, or Elasticsearch is actually reachable!

In [Lesson 31 — Concepts](/lesson/31-concepts), Sriniously taught the **fault-tolerant mindset**, **operational vs. programmer errors**, **proactive health checks**, **retries with exponential backoff**, **global error handling middleware**, and **PII-safe logging with `correlationId`**.

Today, you will harden DocuFlow's error boundaries step by step:

1. Create a clean **Operational Error hierarchy** (`AppError`, `DomainNotFoundError`, `DomainConflictError`, `WorkspaceQuotaExceededError`) so your services stay free of HTTP plumbing.
2. Build and register a **NestJS `GlobalExceptionFilter`** that turns every error—domain errors, validation errors, PostgreSQL SQLSTATE codes (`23505`, `23503`, `22P02`), and unexpected crashes—into one clean, safe JSON envelope with `correlationId`.
3. Write a reusable **`withExponentialBackoff()`** helper for transient external calls (like Elasticsearch searches).
4. Split `/health` into **`GET /health/live`** and **`GET /health/ready`**, running real live checks against PostgreSQL, Redis, and Elasticsearch.

> [!IMPORTANT]
> **Stay on Schedule:** Do **not** add full typed configuration validation schemas (Lesson 34) or Pino/OpenTelemetry collectors (Lesson 36) yet. Today focuses strictly on error taxonomy, global exception filtering, retries, and deep readiness probes.

---

## Plain-English Primer: Operational Errors, Exception Filters & Health Probes

If you have never built a global error layer in NestJS before, here is the simple mental model:

1. **Operational Errors vs. Programmer Errors:**
   - **Operational error** = an expected real-world situation (e.g., *"document not found"*, *"workspace quota exceeded"*, *"duplicate slug"*). We tell the client clearly what happened (`4xx`) so they can fix it.
   - **Programmer error** = an unexpected bug in our code (like `Cannot read properties of undefined`). Never show a raw stack trace to the user! Return a safe generic `500 Internal Server Error` with a `correlationId` so support can look up the full stack trace privately in server logs.
2. **NestJS Exception Filter (`@Catch()` + `APP_FILTER`) = A Building-Wide Safety Net:** Instead of wrapping every controller method in repetitive `try/catch` blocks, you stretch **one safety net** underneath your entire app. Whenever *any* controller, service, guard, pipe, or database query throws an error, NestJS drops it straight into `GlobalExceptionFilter.catch()`, which logs it safely and sends back one uniform JSON format.
3. **PostgreSQL SQLSTATE Codes:** PostgreSQL stamps every database error with a standard 5-character code—like `23505` (unique constraint violation), `23503` (missing foreign-key parent), and `22P02` (invalid UUID syntax). Our filter translates those into clean `409`, `404`, and `400` responses with **zero** table or constraint names exposed!
4. **Liveness (`/health/live`) vs. Readiness (`/health/ready`):**
   - **Liveness** asks: *"Is the Node.js server awake?"* Returns `200 OK` instantly with no external calls.
   - **Readiness** asks: *"Are PostgreSQL, Redis, and Elasticsearch all reachable so DocuFlow can handle real traffic?"* Returns `200 OK` if all three respond, or `503 Service Unavailable` telling operators exactly which dependency is down.

> [!TIP]
> **Read the Official Docs (5–10 minutes):** Bookmark and skim these official guides before you start coding:
> - [NestJS Exception Filters](https://docs.nestjs.com/exception-filters) — How `@Catch()`, `ArgumentsHost`, and `APP_FILTER` work.
> - [PostgreSQL Error Codes (SQLSTATE Appendix)](https://www.postgresql.org/docs/current/errcodes-appendix.html) — Official reference for `23505`, `23503`, `22P02`, and `40P01`.
> - [OWASP Error Handling Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Error_Handling_Cheat_Sheet.html) — Industry best practices for safe error responses and PII-free logs.

---

## Requirements & Expected Behavior

Your fault-tolerant error layer in `docuflow/` must satisfy all five requirements:

1. **Unified JSON Error Contract:** Every error across the entire API returns this exact shape:
   ```json
   {
     "statusCode": 409,
     "errorCode": "UNIQUE_CONSTRAINT_VIOLATION",
     "message": "A resource with this unique value already exists.",
     "correlationId": "req_01J...",
     "timestamp": "2026-12-02T18:00:00.000Z"
   }
   ```
2. **Centralized Mapping (Zero Leakage):**
   - `class-validator` `BadRequestException` -> `400` with a structured `details` array.
   - TypeORM `QueryFailedError`: `23505` -> `409`, `23503` -> `404`, `22P02` -> `400` (zero raw SQL or constraint names).
   - Unknown/programmer errors -> `500` with generic `"An unexpected internal server error occurred."`.
3. **PII-Safe Structured Logs:** Logs include `correlationId`, `userId`, `method`, `path`, `statusCode`, and internal message/stack for `5xx`—never `authorization` headers, passwords, tokens, or raw emails.
4. **Exponential Backoff Helper:** `withExponentialBackoff()` wraps transient external calls (such as Elasticsearch search) with capped retries and random jitter.
5. **Deep Health Probes:** `GET /health/live` returns `200 OK` immediately; `GET /health/ready` checks PostgreSQL (`SELECT 1`), Redis (`PING`), and Elasticsearch (`ping()`) in parallel and returns `200` or `503`.

---

## Step-by-Step Implementation Guidance

### Step 1 — Define Your Operational Error Hierarchy

Create `src/common/errors/app.error.ts` so your services can throw meaningful domain errors without knowing anything about HTTP or Express:

```typescript
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    public readonly publicMessage: string,
    public readonly isOperational = true,
    public readonly details?: Array<{ field?: string; message: string }>,
  ) {
    super(publicMessage);
    this.name = new.target.name;
  }
}

export class DomainNotFoundError extends AppError {
  constructor(resource: string) {
    super(404, 'RESOURCE_NOT_FOUND', `${resource} was not found.`);
  }
}

export class DomainConflictError extends AppError {
  constructor(message = 'Operation conflicts with current resource state.') {
    super(409, 'RESOURCE_CONFLICT', message);
  }
}

export class WorkspaceQuotaExceededError extends AppError {
  constructor() {
    super(403, 'WORKSPACE_QUOTA_EXCEEDED', 'Workspace storage quota has been exceeded.');
  }
}
```

### Step 2 — Worked Example (Line-by-Line): Build & Register `GlobalExceptionFilter`

Let's walk through our building-wide safety net together. Create `src/common/filters/global-exception.filter.ts`:

```typescript
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { EntityNotFoundError, QueryFailedError } from 'typeorm';
import { AppError } from '../errors/app.error';

interface PgDriverError {
  code?: string;
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & { requestId?: string; user?: { id?: string } }>();
    const res = ctx.getResponse<Response>();

    const correlationId = req.requestId ?? (req.headers['x-request-id'] as string) ?? 'unknown';
    const userId = req.user?.id ?? 'anonymous';
    const mapped = this.mapException(exception);

    // Log safely: correlationId + userId only (ZERO passwords, tokens, or raw emails)
    if (mapped.statusCode >= 500) {
      this.logger.error(
        JSON.stringify({
          correlationId,
          userId,
          method: req.method,
          path: req.url,
          statusCode: mapped.statusCode,
          errorCode: mapped.errorCode,
          internalError: exception instanceof Error ? exception.message : String(exception),
        }),
        exception instanceof Error ? exception.stack : undefined,
      );
    } else {
      this.logger.warn(
        JSON.stringify({
          correlationId,
          userId,
          method: req.method,
          path: req.url,
          statusCode: mapped.statusCode,
          errorCode: mapped.errorCode,
        }),
      );
    }

    res.status(mapped.statusCode).json({
      statusCode: mapped.statusCode,
      errorCode: mapped.errorCode,
      message: mapped.message,
      correlationId,
      timestamp: new Date().toISOString(),
      ...(mapped.details ? { details: mapped.details } : {}),
    });
  }

  private mapException(exception: unknown): {
    statusCode: number;
    errorCode: string;
    message: string;
    details?: Array<{ field?: string; message: string }>;
  } {
    if (exception instanceof AppError) {
      return {
        statusCode: exception.statusCode,
        errorCode: exception.errorCode,
        message: exception.publicMessage,
        details: exception.details,
      };
    }

    if (exception instanceof EntityNotFoundError) {
      return {
        statusCode: 404,
        errorCode: 'RESOURCE_NOT_FOUND',
        message: 'The requested resource was not found.',
      };
    }

    if (exception instanceof QueryFailedError) {
      const code = (exception.driverError as PgDriverError | undefined)?.code;
      if (code === '23505') {
        return {
          statusCode: 409,
          errorCode: 'UNIQUE_CONSTRAINT_VIOLATION',
          message: 'A resource with this unique value already exists.',
        };
      }
      if (code === '23503') {
        return {
          statusCode: 404,
          errorCode: 'RELATED_RESOURCE_NOT_FOUND',
          message: 'A referenced parent resource does not exist.',
        };
      }
      if (code === '22P02') {
        return {
          statusCode: 400,
          errorCode: 'INVALID_IDENTIFIER_FORMAT',
          message: 'One or more provided identifiers have an invalid format.',
        };
      }
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse() as string | { message?: string | string[] };
      const rawMessage = typeof body === 'string' ? body : body.message;
      const details = Array.isArray(rawMessage)
        ? rawMessage.map((m) => ({ message: m }))
        : undefined;
      return {
        statusCode: status,
        errorCode: status === 400 ? 'VALIDATION_ERROR' : 'HTTP_ERROR',
        message: Array.isArray(rawMessage)
          ? 'Request validation failed.'
          : (rawMessage ?? exception.message),
        details,
      };
    }

    // Masked fallback for unexpected programmer / runtime errors
    return {
      statusCode: 500,
      errorCode: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected internal server error occurred.',
    };
  }
}
```

**What each piece does (line by line):**
- `@Catch()` (with no arguments): Catches **every** exception thrown anywhere in the request lifecycle—not just `HttpException`.
- `host.switchToHttp()`: Gives us access to Express's `req` and `res` objects so we can read `correlationId` (`X-Request-ID`) and send our JSON response.
- `statusCode >= 500` vs `< 500`: Logs full internal error details + stack trace for server bugs (`logger.error`), while logging lightweight warnings for expected `4xx` client mistakes (`logger.warn`).
- `QueryFailedError`: Reads the PostgreSQL `code` (`23505`, `23503`, `22P02`) and returns a safe, human-readable message without leaking table or index names.
- Final fallback: Masks any unknown crash behind a safe `500` message so internal secrets or stack traces never reach the browser.

Register the filter globally in `src/app.module.ts` using NestJS's `APP_FILTER` token:

```typescript
import { APP_FILTER } from '@nestjs/core';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';

// Inside @Module({ providers: [...] })
{ provide: APP_FILTER, useClass: GlobalExceptionFilter },
```

### Step 3 — Now Your Turn: Add `withExponentialBackoff()` for Transient Calls

Create `src/common/resilience/retry.util.ts` and wrap `SearchService.searchDocuments()` with it (e.g., `maxAttempts: 3`, `baseDelayMs: 200`) so brief Elasticsearch hiccups recover automatically without flooding a stressed cluster:

```typescript
export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  isRetryable?: (err: unknown) => boolean;
}

export async function withExponentialBackoff<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      attempt += 1;
      const retryable = options.isRetryable ? options.isRetryable(err) : true;
      if (!retryable || attempt >= options.maxAttempts) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 100);
      const delayMs = options.baseDelayMs * Math.pow(2, attempt - 1) + jitter;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
```

### Step 4 — Now Your Turn: Split `/health` into `/health/live` & `/health/ready`

Update your `HealthController`:
1. **`GET /health/live`:** Immediately returns `200 OK` with `{ status: 'alive' }` (zero external calls).
2. **`GET /health/ready`:** Inject `DataSource` (PostgreSQL), `RedisCacheService` (add a `ping()` method returning `await this.client.ping()`), and `SearchService` (add a `ping()` method returning `await this.client.ping()`).
   - Run all three checks in parallel with `Promise.allSettled([...])` (with a short ~2s timeout so a hanging dependency doesn't stall the probe).
   - If all three are `'fulfilled'`, return `200 OK` with `{ status: 'ready', dependencies: { postgres: 'up', redis: 'up', elasticsearch: 'up' } }`.
   - If any check fails, return **`503 Service Unavailable`** with `{ status: 'degraded', dependencies: { ... } }` showing exactly which dependency is `'down'`.

---

## Exercises & Independent Challenges

### Exercise 1 — Graceful Degradation When Elasticsearch Is Down
When Elasticsearch is completely unreachable during `GET /api/v1/workspaces/:workspaceId/documents/search?q=...`, catch the final error after `withExponentialBackoff()` finishes and either:
- Return a clean `503 Service Unavailable` (`SEARCH_TEMPORARILY_UNAVAILABLE`), **or**
- Degrade gracefully to a capped PostgreSQL `title ILIKE` search and attach response header `X-Search-Degraded: true`!

### Exercise 2 — Audit Your Login Endpoint for Account Enumeration
Check your login endpoint from Lesson 16 and verify that *"email not found"* and *"wrong password"* return the **exact same** `401 Unauthorized` status and `"Invalid email or password"` message—and confirm neither the raw email nor password ever appears in your server logs.

---

## Testing & Verification Instructions

Run these commands against your live DocuFlow server to verify every error path and health probe:

```bash
# 1. Invalid UUID -> expect 400 Bad Request with INVALID_IDENTIFIER_FORMAT (zero raw Postgres text!)
curl -i http://localhost:3000/api/v1/workspaces/not-a-valid-uuid/documents

# 2. Duplicate workspace slug -> expect 409 Conflict with UNIQUE_CONSTRAINT_VIOLATION
curl -i -X POST http://localhost:3000/api/v1/workspaces \
  -H "Content-Type: application/json" \
  -d '{"slug":"acme-legal","name":"Acme Legal","planQuotaBytes":104857600}'
# Run a second time -> expect 409 with correlationId and ZERO constraint names!

# 3. Liveness probe -> always 200 OK
curl -i http://localhost:3000/health/live

# 4. Readiness probe with all 3 services running -> expect 200 OK
curl -i http://localhost:3000/health/ready
# Expected: {"status":"ready","dependencies":{"postgres":"up","redis":"up","elasticsearch":"up"}}

# 5. Stop Elasticsearch and re-check readiness -> expect 503 Service Unavailable!
docker compose stop elasticsearch
curl -i http://localhost:3000/health/ready
# Expected: HTTP/1.1 503 Service Unavailable with elasticsearch: "down"

# 6. Bring Elasticsearch back up and confirm recovery -> 200 OK
docker compose start elasticsearch
```

Also test a masked `500` by temporarily throwing `new Error('Secret DB password=xyz')` in a dev test route: confirm the HTTP response body only says `"An unexpected internal server error occurred."` plus your `correlationId`, while the full stack trace appears only in your terminal logs.

---

## Acceptance Criteria

- [ ] Operational domain errors (`AppError` subclasses) are cleanly separated from unexpected programmer errors.
- [ ] `GlobalExceptionFilter` is registered globally via `APP_FILTER` and formats every API error into the unified JSON envelope with `correlationId` (`X-Request-ID`).
- [ ] PostgreSQL SQLSTATE codes (`23505`, `23503`, `22P02`) and `EntityNotFoundError` are mapped centrally with zero internal table or constraint name leakage.
- [ ] Unexpected `500` errors return a generic masked message to clients while logging structured diagnostics (with `correlationId` + `userId`, zero PII/secrets).
- [ ] `withExponentialBackoff()` wraps transient external dependency calls with bounded retries and jitter.
- [ ] `GET /health/live` and `GET /health/ready` verify live connectivity to PostgreSQL, Redis, and Elasticsearch and return `503` when any dependency is down.
- [ ] I skimmed [NestJS Exception Filters](https://docs.nestjs.com/exception-filters) and the [PostgreSQL Error Codes](https://www.postgresql.org/docs/current/errcodes-appendix.html), and committed my work.
