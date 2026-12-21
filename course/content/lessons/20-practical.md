## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 18](/lesson/18-practical), you upgraded DocuFlow with declarative DTO validation and transformation (`CreateDocumentDto`, `ListDocumentsQueryDto`, `LoginDto`) using `ValidationPipe`.

Over Lessons 10–18, your `DocumentsController` has quietly become a bit of a "do-it-all" file—handling HTTP headers, business checks, and talking directly to `DocumentsStore`. If we tried to plug in PostgreSQL right now, we'd have to rewrite half the controller!

In [Lesson 19 — Concepts](/lesson/19-concepts), Sriniously walked through the clean **layered architecture** of a real backend: **thin Controllers**, **HTTP-agnostic Services**, **single-responsibility Repositories**, **Middlewares**, and **Request Context** (`X-Request-ID`). Today—wrapping up **Milestone 2**—we will refactor DocuFlow into those three clean layers and add per-request tracing so swapping in PostgreSQL in Lesson 24 takes **zero** changes to your controller or business logic!

> [!IMPORTANT]
> **Stay on Schedule (End of Milestone 2):** Do **not** install PostgreSQL or TypeORM yet—that arrives in [Lesson 24](/lesson/24-practical). Today we build the async `DocumentRepository` interface and back it with `InMemoryDocumentRepository`.

---

## Plain-English Primer: Middleware, `AsyncLocalStorage`, Layers & DI Tokens

Before writing code, here are the 4 building blocks powering today's refactor:

1. **`NestMiddleware` + `MiddlewareConsumer`:** A class implementing `use(req, res, next)` that runs **first** on every request—before Guards, Pipes, and Controllers. You wire it in `AppModule` via `consumer.apply(RequestContextMiddleware).forRoutes('*')`.
2. **`AsyncLocalStorage` (Request Context):** Imagine giving every incoming HTTP request its own private locker (`{ requestId, startedAt, actor }`). Any service deep in your app can open that locker to read `requestId` or the verified `actor`—without passing `req` through five function parameters!
3. **Three Clean Layers:**
   - **Controller** (speaks HTTP: routes, status codes, headers, serialization).
   - **Service** (enforces business rules: zero `express` imports, zero HTTP status codes).
   - **Repository** (reads and writes data: small, single-responsibility async methods).
4. **Custom DI Token (`Symbol('DOCUMENT_REPOSITORY')` + `@Inject(...)`):** Because TypeScript `interface`s vanish at runtime, NestJS can't inject `DocumentRepository` by type name alone. Instead, you create a Symbol token, bind `{ provide: DOCUMENT_REPOSITORY, useClass: InMemoryDocumentRepository }` in `DocumentsModule`, and inject it with `@Inject(DOCUMENT_REPOSITORY)`. In Lesson 24, switching to PostgreSQL is a **one-line change** in `DocumentsModule`!

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Middleware](https://docs.nestjs.com/middleware), [NestJS Custom Providers](https://docs.nestjs.com/fundamentals/custom-providers), and [Node.js `AsyncLocalStorage`](https://nodejs.org/api/async_context.html#class-asynclocalstorage).

---

## Requirements & Expected Behavior

1. **`RequestContextMiddleware` (`X-Request-ID` + Request Logging):**
   - If the client sends a valid `X-Request-ID` header (alphanumeric/UUID/`_-`, up to 64 chars), reuse it; otherwise generate a UUID via `crypto.randomUUID()`.
   - Echo `X-Request-ID` back on **every** HTTP response header (including errors like `400`, `401`, `403`, `404`).
   - Run the request inside `RequestContextService.run(...)` and print one structured JSON log line on `res.on('finish')` containing `requestId`, `method`, `path`, `statusCode`, `durationMs`, `actorId`, and `workspaceId`.
2. **Trusted Identity in Request Context:**
   - `AuthGuard` stores the verified `actor` in `RequestContextService.setActor(actor)`.
   - `DocumentsService.createDocument()` stamps `createdBy` strictly from `RequestContextService.getActor()?.actorId` (never from client input!) and `DocumentWireDto` exposes `createdBy`.
3. **Strict Three-Layer Separation:**
   - `DocumentsController` has **zero** direct storage/Map access and **zero** business rules.
   - `DocumentsService` has **zero** imports from `express` and **zero** HTTP status codes (throws pure domain errors like `DocumentNotFoundError`).
   - `DocumentRepository` defines single-responsibility async methods (`create`, `findById`, `findMany`, `deleteById`).

---

## Step-by-Step Implementation Guidance

### Step 1 — Build `RequestContextService` & `RequestContextMiddleware` (Lead by Example)

Let's walk through the request-tracing pipeline completely so you see how `AsyncLocalStorage` and `NestMiddleware` work together.

First, create `src/common/context/request-context.service.ts`:

```typescript
// src/common/context/request-context.service.ts
import { Injectable } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AuthenticatedActor } from '../../auth/auth.types';

export interface RequestContextStore {
  requestId: string;
  startedAt: number;
  actor?: AuthenticatedActor;
}

@Injectable()
export class RequestContextService {
  private readonly als = new AsyncLocalStorage<RequestContextStore>();

  run<T>(store: RequestContextStore, callback: () => T): T {
    return this.als.run(store, callback);
  }

  getRequestId(): string {
    return this.als.getStore()?.requestId ?? 'unknown';
  }

  setActor(actor: AuthenticatedActor): void {
    const store = this.als.getStore();
    if (store) store.actor = actor;
  }

  getActor(): AuthenticatedActor | undefined {
    return this.als.getStore()?.actor;
  }
}
```

Now create `src/common/middleware/request-context.middleware.ts`:

```typescript
// src/common/middleware/request-context.middleware.ts
import { Injectable, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { RequestContextService } from '../context/request-context.service';

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  constructor(private readonly requestContext: RequestContextService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const incomingId = req.header('x-request-id');
    const requestId =
      incomingId && /^[a-zA-Z0-9_-]{1,64}$/.test(incomingId)
        ? incomingId
        : randomUUID();

    const startedAt = Date.now();
    res.setHeader('X-Request-ID', requestId);

    // Log once the response finishes sending
    res.on('finish', () => {
      const actor = this.requestContext.getActor();
      console.log(
        JSON.stringify({
          level: 'info',
          requestId,
          method: req.method,
          path: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Date.now() - startedAt,
          actorId: actor?.actorId ?? null,
          workspaceId: actor?.workspaceId ?? null,
        }),
      );
    });

    // Everything downstream (Guards, Pipes, Controllers, Services) runs inside this context!
    this.requestContext.run({ requestId, startedAt }, () => next());
  }
}
```

### Step 2 — Now Your Turn: Wire Context Globally & Populate `actor`

1. Wrap `RequestContextService` in a `@Global()` `RequestContextModule` (imported in `AppModule`) so any guard, controller, or service can inject it.
2. Make `AppModule` implement `NestModule` and register `consumer.apply(RequestContextMiddleware).forRoutes('*')`.
3. Inside `AuthGuard.canActivate(...)` (from Lesson 16), call `this.requestContext.setActor(actor)` right after verifying the JWT or API key!

### Step 3 — Now Your Turn: Define `DocumentRepository` & `InMemoryDocumentRepository`

1. Create `src/documents/repositories/document.repository.ts`:
   - Export `export const DOCUMENT_REPOSITORY = Symbol('DOCUMENT_REPOSITORY');`.
   - Export `interface DocumentRepository` with four async methods: `create(record)`, `findById(workspaceId, documentId)`, `findMany({ workspaceId, status, limit, offset })`, and `deleteById(workspaceId, documentId)`.
2. Refactor your Lesson 12/14 `DocumentsStore` into `src/documents/repositories/in-memory-document.repository.ts` implementing `DocumentRepository` (using `async` methods so the signature already matches PostgreSQL!).

### Step 4 — Now Your Turn: Create `DocumentsService` & Thin Out `DocumentsController`

1. Create `src/documents/documents.service.ts` (`@Injectable()`):
   - Inject `@Inject(DOCUMENT_REPOSITORY) private readonly repo: DocumentRepository` and `private readonly requestContext: RequestContextService`.
   - Keep **zero** `express` or HTTP imports! Stamp `createdBy: this.requestContext.getActor()?.actorId ?? 'system'` when creating a document, and throw a pure `DocumentNotFoundError` when a document isn't found.
2. Update `DocumentsController` so it **only** handles routes, guards, DTOs, calling `DocumentsService`, `ETag`/`304`, and `DocumentSerializer`.
3. In `DocumentsModule`, register:
   ```typescript
   providers: [
     DocumentsService,
     { provide: DOCUMENT_REPOSITORY, useClass: InMemoryDocumentRepository },
   ],
   ```

---

## Exercises & Independent Challenges

### Exercise 1 — Domain-to-HTTP Exception Filter
Create `src/documents/errors/document.errors.ts` with `export class DocumentNotFoundError extends Error {}`, throw it from `DocumentsService.getDocumentById()`, and write a `DomainExceptionFilter` that catches `DocumentNotFoundError` and returns `404 Not Found` with the `requestId` from `RequestContextService` included in the JSON body!

### Exercise 2 — Prove Request Context Never Leaks Under Concurrency
Write a quick Node script using `Promise.all(...)` that fires 10 requests at the same time with distinct `X-Request-ID` headers (`req-01` through `req-10`) and tokens from both `acme-legal` and `globex-finance`. Confirm every response echoes its own `X-Request-ID` and zero log lines mix up `requestId` or `workspaceId`.

---

## Testing & Verification Instructions

Start DocuFlow (`npm run start:dev`) and verify each architectural boundary:

```bash
# 1. Omit X-Request-ID -> server generates a UUID and echoes it in response headers
curl -i http://localhost:3000/health

# 2. Send your own X-Request-ID -> server echoes the exact same ID back
curl -i -H "X-Request-ID: trace_docuflow_001" http://localhost:3000/health

# 3. Create document -> verify createdBy is stamped from verified actor (NOT body)
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "X-Request-ID: trace_create_002" \
  -H "Content-Type: application/json" \
  -d '{"title":"Layered Architecture Spec","mimeType":"application/pdf","sizeBytes":8192}'

# 4. Missing document -> expect 404 Not Found with X-Request-ID echoed
curl -i -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "X-Request-ID: trace_missing_003" \
  http://localhost:3000/api/v1/workspaces/acme-legal/documents/doc_does_not_exist
```

Check your terminal logs: every request should print one structured JSON line with `requestId`, `method`, `path`, `statusCode`, `durationMs`, `actorId`, and `workspaceId`.

---

## Acceptance Criteria

- [ ] `RequestContextService` uses `AsyncLocalStorage` to isolate `requestId`, `startedAt`, and verified `actor` per request.
- [ ] `RequestContextMiddleware` runs globally before guards/controllers, echoes `X-Request-ID` on every response, and logs structured completion JSON.
- [ ] `AuthGuard` stores `actor` in `RequestContextService`, and `DocumentsService` stamps `createdBy` strictly from Request Context.
- [ ] `DocumentsController` has zero direct storage access; `DocumentsService` has zero `express` imports or HTTP status codes.
- [ ] `DocumentRepository` defines async single-responsibility methods injected via `DOCUMENT_REPOSITORY` (`InMemoryDocumentRepository`).
- [ ] I read [NestJS Middleware](https://docs.nestjs.com/middleware) and [NestJS Custom Providers](https://docs.nestjs.com/fundamentals/custom-providers) and committed my work, completing **Milestone 2**!
