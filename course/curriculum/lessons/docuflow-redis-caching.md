## Where DocuFlow Stands and What We Are Building

At the end of [DocuFlow Milestone 7: Tenant-Scoped Full-Text Search and GIN Indexes](/lesson/docuflow-postgres-search), DocuFlow serves ranked, tenant-isolated full-text search straight out of PostgreSQL's GIN index.

In **Milestone 7 (Part 2)**, we add **Redis 7** to accelerate DocuFlow's workspace status summary endpoint (`GET /api/v1/workspaces/:workspaceId/counts`) while obeying every production caching invariant we studied in Lessons 60 and 61:

- Add a dedicated **Redis 7** cache container to `compose.yaml` (`127.0.0.1:56379`) configured as a pure LRU cache (`maxmemory 128mb`, `allkeys-lru`, persistence disabled).
- Build a reusable `RedisCacheService` with:
  - **Fail-open configuration:** `disableOfflineQueue: true`, bounded `connectTimeout: 500`, safe `'error'` listener, and automatic fallback to PostgreSQL whenever Redis is unreachable.
  - **In-process Singleflight coalescing:** collapses concurrent cold misses for the same key into a single PostgreSQL query.
  - **Clean NestJS shutdown (`onApplicationShutdown`):** closes the Redis socket cleanly so `SIGTERM` and Vitest exit without lingering handles.
- Implement `GET /api/v1/workspaces/:workspaceId/counts` returning `{ source: 'cache' | 'database', counts }` using strict tenant-scoped keys (`flow:counts:<workspaceId>`) and a `10`-second TTL.
- Wire **explicit post-commit cache invalidation** whenever a workspace's document status counts change (create, upload complete, delete, ingestion `INDEXED`/`FAILED`).
- Prove cache hits, explicit invalidation, tenant isolation, singleflight deduplication, and **live fail-open degradation when Redis is down** with automated Vitest + Supertest tests.

---

## Conceptual Prerequisites and Architecture

This milestone directly implements:

- [Caching Fundamentals, Cache-Aside, TTL, Eviction, and Invalidation](/lesson/caching-fundamentals-invalidation)
- [Cache Stampedes, Stale Data, and Redis Internals and Failure Modes](/lesson/cache-stampedes-consistency-redis)
- [DocuFlow Milestone 4: Workspace RBAC, Tenant Isolation, and Security Tests](/lesson/docuflow-rbac-tenant-isolation)

```mermaid
flowchart TD
    Req["GET /api/v1/workspaces/:ws/counts"] --> Guard["WorkspaceAccessGuard (Live Postgres Auth)"]
    Guard -->|"403 Forbidden"| Deny["Reject Unauthorized Tenant"]
    Guard -->|"Authorized"| Ctrl["CountsController"]
    Ctrl --> Svc["CountsService (key = 'flow:counts:' + ws)"]
    Svc --> Cache["RedisCacheService (disableOfflineQueue: true, connectTimeout: 500ms)"]
    Cache -->|"Redis Hit"| Hit["200 OK { source: 'cache', counts }"]
    Cache -->|"Miss OR Redis Error (Fail-Open)"| SF["Singleflight Coalescer (inFlight Map)"]
    SF -->|"1 SQL Query per Cold Key"| DB["PostgreSQL: SELECT status, COUNT(*) GROUP BY status"]
    DB --> BestEffort["Best-Effort SET EX 10 (catch errors)"]
    BestEffort --> Miss["200 OK { source: 'database', counts }"]
```

### Target Directory Structure

```text
docuflow/
├── compose.yaml                                 (updated: adds redis service on 127.0.0.1:56379)
├── src/
│   ├── app.module.ts                            (updated: imports CacheModule & CountsModule)
│   ├── cache/
│   │   ├── cache-keys.ts                        (new: centralized tenant-scoped key builders)
│   │   ├── cache.module.ts                      (new: global/shared cache NestJS module)
│   │   └── redis-cache.service.ts               (new: fail-open Redis client + singleflight + shutdown)
│   ├── counts/
│   │   ├── counts.controller.ts                 (new: GET /api/v1/workspaces/:workspaceId/counts)
│   │   ├── counts.module.ts                     (new: DI wiring)
│   │   └── counts.service.ts                    (new: Cache-Aside aggregation + invalidation helper)
│   ├── documents/
│   │   └── documents.service.ts                 (updated: invalidates flow:counts:<ws> after writes)
│   └── processing/
│       └── ingestion.worker.ts                  (updated: invalidates flow:counts:<ws> on INDEXED/FAILED)
└── test/
    └── counts-cache.e2e.test.ts                 (new: hit, invalidation, isolation, singleflight, fail-open tests)
```

---

## Step 1: Add Redis 7 to `compose.yaml` and Install `redis`

Update `compose.yaml` to include a dedicated `redis` cache service bound strictly to loopback `127.0.0.1:56379`:

```yaml
# Partial addition to compose.yaml under services:
  redis:
    image: redis:7-alpine
    command:
      - redis-server
      - --maxmemory
      - 128mb
      - --maxmemory-policy
      - allkeys-lru
      - --save
      - ""
      - --appendonly
      - "no"
    ports:
      - "127.0.0.1:56379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5
```

Look at those four flags—they directly apply Lesson 60 and Lesson 61:
- `--maxmemory 128mb` + `--maxmemory-policy allkeys-lru`: bounds RAM and evicts least-recently-used keys automatically instead of failing writes.
- `--save ""` + `--appendonly no`: disables RDB `fork()` snapshots and AOF disk logging because PostgreSQL is our durable source of truth and this Redis instance is purely a disposable cache.

Start Redis and install the official `redis` Node.js client:

```bash
docker compose up -d redis
npm install redis
```

Verify Redis is reachable:

```bash
docker compose exec redis redis-cli ping
# Expected output: PONG
```

Add `REDIS_URL=redis://127.0.0.1:56379` to your local `.env` (and `.env.example`).

---

## Step 2: Centralize Tenant-Scoped Cache Keys

Never scatter raw string concatenations like `'counts:' + id` across controllers and workers—a single typo breaks invalidation silently or creates key collisions.

Create `src/cache/cache-keys.ts`:

```ts
// src/cache/cache-keys.ts
const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,128}$/;

export function workspaceCountsKey(workspaceId: string): string {
  if (!SAFE_SEGMENT.test(workspaceId)) {
    throw new Error(`Invalid workspaceId for cache key: "${workspaceId}"`);
  }
  return `flow:counts:${workspaceId}`;
}
```

Validating the segment guarantees user-controlled route parameters can never inject colons, whitespace, or wildcard patterns into Redis keys.

---

## Step 3: Build the Fail-Open `RedisCacheService` with Singleflight

Create `src/cache/redis-cache.service.ts`:

**Build `src/cache/cache-keys.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · src/cache/redis-cache.service.ts.** Add this immediately after the preceding part in `src/cache/cache-keys.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0140
// src/cache/redis-cache.service.ts
import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';

export type CacheSource = 'cache' | 'database';

export interface CachedLoadResult<T> {
  source: CacheSource;
  value: T;
}

@Injectable()
export class RedisCacheService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RedisCacheService.name);
  private readonly client: RedisClientType | null;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private isShuttingDown = false;

  constructor() {
    const redisUrl = process.env.REDIS_URL?.trim();
    if (!redisUrl) {
      this.client = null;
      return;
    }

```

**Check this part.** src/cache/redis-cache.service.ts import { createClient, type RedisClientType } from 'redis'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-redis-caching-0140-practice-1" type="testing-challenge" title="Verify the failure boundary in cache-keys.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/cache/cache-keys.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · this.client = createClient({.** Add this immediately after the preceding part in `src/cache/cache-keys.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0140
    this.client = createClient({
      url: redisUrl,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 500,
        reconnectStrategy: (retries) => {
          if (this.isShuttingDown) return false;
          // In test environments or unreachable ports, cap retries quickly
          if (process.env.REDIS_RECONNECT === 'false') return false;
          return Math.min(retries * 200, 3_000);
        },
      },
    });

    // CRITICAL: Without an 'error' listener, Node.js crashes with an unhandled error event
    this.client.on('error', (err: Error) => {
      this.logger.warn(`Redis unavailable (failing open): ${err.message}`);
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.connect();
    } catch (err) {
      // Fail open on startup: app boots cleanly even if Redis is down
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Initial Redis connection failed (continuing fail-open): ${msg}`);
    }
  }

```

**Check this part.** this.client = createClient({ disableOfflineQueue: true, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · async onApplicationShutdown(): Promise<void> {.** Add this immediately after the preceding part in `src/cache/cache-keys.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0140
  async onApplicationShutdown(): Promise<void> {
    this.isShuttingDown = true;
    if (!this.client) return;
    try {
      if (this.client.isReady) {
        await this.client.quit();
      } else if (this.client.isOpen) {
        this.client.destroy();
      }
    } catch {
      this.client.destroy();
    }
  }

  isAvailable(): boolean {
    return Boolean(this.client?.isReady);
  }

  async getJson<T>(key: string): Promise<T | null> {
    if (!this.client?.isReady) return null;
    try {
      const raw = await this.client.get(key);
      if (raw === null) return null;
      return JSON.parse(raw) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis GET failed for "${key}" (failing open): ${msg}`);
      return null;
    }
  }

```

**Check this part.** async onApplicationShutdown(): Promise<void> { this.isShuttingDown = true; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {.** Add this immediately after the preceding part in `src/cache/cache-keys.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0140
  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (!this.client?.isReady) return;
    try {
      await this.client.set(key, JSON.stringify(value), { EX: ttlSeconds });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis SET failed for "${key}" (ignored): ${msg}`);
    }
  }

  async del(key: string): Promise<void> {
    if (!this.client?.isReady) return;
    try {
      await this.client.del(key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis DEL failed for "${key}" (TTL will bound staleness): ${msg}`);
    }
  }

```

**Check this part.** async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> { if (!this.client?.isReady) return; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-redis-caching-0140-practice-2" type="testing-challenge" title="Verify the failure boundary in cache-keys.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/cache/cache-keys.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · * Cache-Aside helper combining fail-open Redis lookups with.** Add this immediately after the preceding part in `src/cache/cache-keys.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0140
  /**
   * Cache-Aside helper combining fail-open Redis lookups with
   * in-process singleflight request coalescing to prevent stampedes.
   */
  async getOrLoad<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
  ): Promise<CachedLoadResult<T>> {
    const cached = await this.getJson<T>(key);
    if (cached !== null) {
      return { source: 'cache', value: cached };
    }

    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return { source: 'database', value: await existing };
    }

    const loadPromise = (async () => {
      const fresh = await loader();
      await this.setJson(key, fresh, ttlSeconds);
      return fresh;
    })();

```

**Check this part.** * Cache-Aside helper combining fail-open Redis lookups with * in-process singleflight request coalescing to prevent stampedes. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · this.inFlight.set(key, loadPromise);.** Add this immediately after the preceding part in `src/cache/cache-keys.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0140
    this.inFlight.set(key, loadPromise);
    try {
      const value = await loadPromise;
      return { source: 'database', value };
    } finally {
      this.inFlight.delete(key);
    }
  }
}
```

**Check this part.** this.inFlight.set(key, loadPromise); const value = await loadPromise; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-redis-caching-0140" file="src/cache/cache-keys.ts" title="Complete cache-keys.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/cache/redis-cache.service.ts
import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';

export type CacheSource = 'cache' | 'database';

export interface CachedLoadResult<T> {
  source: CacheSource;
  value: T;
}

@Injectable()
export class RedisCacheService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RedisCacheService.name);
  private readonly client: RedisClientType | null;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private isShuttingDown = false;

  constructor() {
    const redisUrl = process.env.REDIS_URL?.trim();
    if (!redisUrl) {
      this.client = null;
      return;
    }

    this.client = createClient({
      url: redisUrl,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 500,
        reconnectStrategy: (retries) => {
          if (this.isShuttingDown) return false;
          // In test environments or unreachable ports, cap retries quickly
          if (process.env.REDIS_RECONNECT === 'false') return false;
          return Math.min(retries * 200, 3_000);
        },
      },
    });

    // CRITICAL: Without an 'error' listener, Node.js crashes with an unhandled error event
    this.client.on('error', (err: Error) => {
      this.logger.warn(`Redis unavailable (failing open): ${err.message}`);
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.connect();
    } catch (err) {
      // Fail open on startup: app boots cleanly even if Redis is down
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Initial Redis connection failed (continuing fail-open): ${msg}`);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.isShuttingDown = true;
    if (!this.client) return;
    try {
      if (this.client.isReady) {
        await this.client.quit();
      } else if (this.client.isOpen) {
        this.client.destroy();
      }
    } catch {
      this.client.destroy();
    }
  }

  isAvailable(): boolean {
    return Boolean(this.client?.isReady);
  }

  async getJson<T>(key: string): Promise<T | null> {
    if (!this.client?.isReady) return null;
    try {
      const raw = await this.client.get(key);
      if (raw === null) return null;
      return JSON.parse(raw) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis GET failed for "${key}" (failing open): ${msg}`);
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (!this.client?.isReady) return;
    try {
      await this.client.set(key, JSON.stringify(value), { EX: ttlSeconds });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis SET failed for "${key}" (ignored): ${msg}`);
    }
  }

  async del(key: string): Promise<void> {
    if (!this.client?.isReady) return;
    try {
      await this.client.del(key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis DEL failed for "${key}" (TTL will bound staleness): ${msg}`);
    }
  }

  /**
   * Cache-Aside helper combining fail-open Redis lookups with
   * in-process singleflight request coalescing to prevent stampedes.
   */
  async getOrLoad<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
  ): Promise<CachedLoadResult<T>> {
    const cached = await this.getJson<T>(key);
    if (cached !== null) {
      return { source: 'cache', value: cached };
    }

    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return { source: 'database', value: await existing };
    }

    const loadPromise = (async () => {
      const fresh = await loader();
      await this.setJson(key, fresh, ttlSeconds);
      return fresh;
    })();

    this.inFlight.set(key, loadPromise);
    try {
      const value = await loadPromise;
      return { source: 'database', value };
    } finally {
      this.inFlight.delete(key);
    }
  }
}
```
::::
### Key Reliability Decisions in `RedisCacheService`

1. **Non-blocking startup (`onModuleInit`):** If Redis is down when DocuFlow starts, `connect()` catches the error and logs a warning instead of crashing the API server.
2. **`isReady` guard + `disableOfflineQueue: true`:** When Redis is disconnected or reconnecting, `getJson` returns `null` in **0 microseconds**—zero socket wait, zero offline command backlog.
3. **Always clean `this.inFlight.delete(key)` in `finally`:** Even if PostgreSQL throws a transient error, the failed promise is purged immediately so subsequent retries recover cleanly.
4. **Clean teardown (`onApplicationShutdown`):** Using `quit()` when ready and `destroy()` when half-open guarantees no orphaned TCP timers keep the Node.js event loop alive after tests finish.

Create `src/cache/cache.module.ts`:

```ts
// src/cache/cache.module.ts
import { Global, Module } from '@nestjs/common';
import { RedisCacheService } from './redis-cache.service.js';

@Global()
@Module({
  providers: [RedisCacheService],
  exports: [RedisCacheService],
})
export class CacheModule {}
```

Marking `CacheModule` as `@Global()` lets `CountsService`, `DocumentsService`, and `IngestionWorker` inject `RedisCacheService` cleanly without circular module imports.

---

## Step 4: Implement `CountsService`, `CountsController`, and `CountsModule`

Create `src/counts/counts.service.ts`:

**Build `src/cache/cache.module.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · src/counts/counts.service.ts.** Add this immediately after the preceding part in `src/cache/cache.module.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0319
// src/counts/counts.service.ts
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { CacheSource, RedisCacheService } from '../cache/redis-cache.service.js';
import { workspaceCountsKey } from '../cache/cache-keys.js';

export interface StatusCount {
  status: string;
  total: number;
}

export interface WorkspaceCountsResponse {
  source: CacheSource;
  counts: StatusCount[];
}

const COUNTS_TTL_SECONDS = 10;

@Injectable()
export class CountsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly cache: RedisCacheService,
  ) {}

  async getWorkspaceCounts(workspaceId: string): Promise<WorkspaceCountsResponse> {
    const key = workspaceCountsKey(workspaceId);

```

**Check this part.** src/counts/counts.service.ts import { Injectable } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-redis-caching-0319-practice-1" type="testing-challenge" title="Verify the failure boundary in cache.module.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/cache/cache.module.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · const { source, value } = await this.cache.getOrLoad<StatusCount[]>(.** Add this immediately after the preceding part in `src/cache/cache.module.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0319
    const { source, value } = await this.cache.getOrLoad<StatusCount[]>(
      key,
      COUNTS_TTL_SECONDS,
      async () => {
        const result = await this.db.query<StatusCount>(
          `SELECT status, COUNT(*)::int AS total
           FROM documents
           WHERE workspace_id = $1
           GROUP BY status
           ORDER BY status ASC`,
          [workspaceId],
        );
        return result.rows;
      },
    );

    return { source, counts: value };
  }

  async invalidateWorkspaceCounts(workspaceId: string): Promise<void> {
    await this.cache.del(workspaceCountsKey(workspaceId));
  }
}
```

**Check this part.** const { source, value } = await this.cache.getOrLoad<StatusCount[]>( const result = await this.db.query<StatusCount>( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-redis-caching-0319" file="src/cache/cache.module.ts" title="Complete cache.module.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/counts/counts.service.ts
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { CacheSource, RedisCacheService } from '../cache/redis-cache.service.js';
import { workspaceCountsKey } from '../cache/cache-keys.js';

export interface StatusCount {
  status: string;
  total: number;
}

export interface WorkspaceCountsResponse {
  source: CacheSource;
  counts: StatusCount[];
}

const COUNTS_TTL_SECONDS = 10;

@Injectable()
export class CountsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly cache: RedisCacheService,
  ) {}

  async getWorkspaceCounts(workspaceId: string): Promise<WorkspaceCountsResponse> {
    const key = workspaceCountsKey(workspaceId);

    const { source, value } = await this.cache.getOrLoad<StatusCount[]>(
      key,
      COUNTS_TTL_SECONDS,
      async () => {
        const result = await this.db.query<StatusCount>(
          `SELECT status, COUNT(*)::int AS total
           FROM documents
           WHERE workspace_id = $1
           GROUP BY status
           ORDER BY status ASC`,
          [workspaceId],
        );
        return result.rows;
      },
    );

    return { source, counts: value };
  }

  async invalidateWorkspaceCounts(workspaceId: string): Promise<void> {
    await this.cache.del(workspaceCountsKey(workspaceId));
  }
}
```
::::
Create `src/counts/counts.controller.ts`:

```ts
// src/counts/counts.controller.ts
import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { WorkspaceAccessGuard } from '../auth/workspace-access.guard.js';
import { CountsService, WorkspaceCountsResponse } from './counts.service.js';

@Controller('api/v1/workspaces/:workspaceId')
@UseGuards(WorkspaceAccessGuard)
export class CountsController {
  constructor(private readonly countsService: CountsService) {}

  @Get('counts')
  async getCounts(
    @Param('workspaceId') workspaceId: string,
  ): Promise<WorkspaceCountsResponse> {
    return this.countsService.getWorkspaceCounts(workspaceId);
  }
}
```

Create `src/counts/counts.module.ts`:

```ts
// src/counts/counts.module.ts
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { CountsController } from './counts.controller.js';
import { CountsService } from './counts.service.js';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [CountsController],
  providers: [CountsService],
  exports: [CountsService],
})
export class CountsModule {}
```

Register `CacheModule` and `CountsModule` in `src/app.module.ts`.

---

## Step 5: Wire Explicit Post-Commit Cache Invalidation

A 10-second TTL already bounds worst-case staleness, but users who just uploaded or deleted a document expect their dashboard counts to update immediately.

Inject `RedisCacheService` into every service that mutates a document's existence or `status`, and call `del(workspaceCountsKey(workspaceId))` **strictly after** the PostgreSQL write commits:

```ts
// Partial snippet in src/documents/documents.service.ts
import { RedisCacheService } from '../cache/redis-cache.service.js';
import { workspaceCountsKey } from '../cache/cache-keys.js';

// Inside createDocument(workspaceId, dto):
const created = await this.repository.create(workspaceId, dto);
await this.cache.del(workspaceCountsKey(workspaceId));
return created;

// Inside deleteDocument(workspaceId, documentId):
await this.repository.delete(workspaceId, documentId);
await this.cache.del(workspaceCountsKey(workspaceId));

// Inside completeUpload(workspaceId, documentId): (status -> QUEUED)
const queued = await this.repository.markQueued(workspaceId, documentId, metadata);
await this.cache.del(workspaceCountsKey(workspaceId));
return queued;
```

And in `src/processing/ingestion.worker.ts`, invalidate whenever a worker transitions a document to `PROCESSING`, `INDEXED`, or `FAILED`:

```ts
// Partial snippet in src/processing/ingestion.worker.ts
// After committing UPDATE documents SET status = 'INDEXED', extracted_text = $2 ...:
await this.cache.del(workspaceCountsKey(job.workspaceId));
```

Why *after* commit, never inside the SQL transaction?
1. If the transaction rolls back, we did not trigger an unnecessary cache miss.
2. If you delete *before* commit, a concurrent reader immediately queries PostgreSQL under `READ COMMITTED`, sees the **old** counts, and re-populates Redis with stale data right before your transaction commits!

---

## Step 6: Write Automated Vitest + Supertest Tests (Including Fail-Open & Singleflight)

Create `test/counts-cache.e2e.test.ts`:

**Build `test/counts-cache.e2e.test.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 8 · test/counts-cache.e2e.test.ts.** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
// test/counts-cache.e2e.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createTestApp, seedWorkspaceUser } from './helpers/test-app.js';
import { DatabaseService } from '../src/database/database.service.js';
import { RedisCacheService } from '../src/cache/redis-cache.service.js';
import { workspaceCountsKey } from '../src/cache/cache-keys.js';

describe('Workspace Counts Redis Caching (Milestone 7 Part 2)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let cache: RedisCacheService;
  let acmeWriterToken: string;
  let otherReaderToken: string;

  beforeAll(async () => {
    process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:56379';
    const ctx = await createTestApp();
    app = ctx.app;
    db = ctx.db;
    cache = app.get(RedisCacheService);
  });

  afterAll(async () => {
    await app.close();
  });

```

**Check this part.** test/counts-cache.e2e.test.ts import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-redis-caching-0462-practice-1" type="testing-challenge" title="Verify the failure boundary in counts-cache.e2e.test.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/counts-cache.e2e.test.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 8 · beforeEach(async () => {.** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
  beforeEach(async () => {
    await db.query('TRUNCATE documents, sessions, memberships, users, workspaces RESTART IDENTITY CASCADE');
    await cache.del(workspaceCountsKey('ws_acme'));
    await cache.del(workspaceCountsKey('ws_other'));

    acmeWriterToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_acme',
      email: 'writer@acme.test',
      role: 'writer',
    });
    otherReaderToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_other',
      email: 'reader@other.test',
      role: 'reader',
    });

    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status)
       VALUES
         ('00000000-0000-4000-8000-000000000101', 'ws_acme', 'Doc A', 'text/plain', 'INDEXED'),
         ('00000000-0000-4000-8000-000000000102', 'ws_acme', 'Doc B', 'text/plain', 'QUEUED'),
         ('00000000-0000-4000-8000-000000000103', 'ws_other', 'Other Doc', 'text/plain', 'INDEXED')`,
    );
  });

  it('serves cold read from database and warm read from Redis cache', async () => {
    expect(cache.isAvailable()).toBe(true);

```

**Check this part.** await db.query('TRUNCATE documents, sessions, memberships, users, workspaces RESTART IDENTITY CASCADE'); await cache.del(workspaceCountsKey('ws_acme')); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 8 · const first = await request(app.getHttpServer()).** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
    const first = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    expect(first.body).toEqual({
      source: 'database',
      counts: [
        { status: 'INDEXED', total: 1 },
        { status: 'QUEUED', total: 1 },
      ],
    });

    const second = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    expect(second.body).toEqual({
      source: 'cache',
      counts: [
        { status: 'INDEXED', total: 1 },
        { status: 'QUEUED', total: 1 },
      ],
    });
  });

```

**Check this part.** const first = await request(app.getHttpServer()) .get('/api/v1/workspaces/ws_acme/counts') Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 8 · it('invalidates cached counts immediately when a new document is created', async () => {.** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
  it('invalidates cached counts immediately when a new document is created', async () => {
    // Warm the cache
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    // Verify warm hit
    const warm = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);
    expect(warm.body.source).toBe('cache');

    // Create a new document (PENDING_UPLOAD) -> triggers cache invalidation
    await request(app.getHttpServer())
      .post('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .send({ title: 'Fresh Report', mimeType: 'text/plain' })
      .expect(201);

    // Next read MUST hit database and reflect the new PENDING_UPLOAD document
    const afterWrite = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

```

**Check this part.** it('invalidates cached counts immediately when a new document is created', async () => { await request(app.getHttpServer()) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 8 · expect(afterWrite.body.source).toBe('database');.** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
    expect(afterWrite.body.source).toBe('database');
    expect(afterWrite.body.counts).toEqual([
      { status: 'INDEXED', total: 1 },
      { status: 'PENDING_UPLOAD', total: 1 },
      { status: 'QUEUED', total: 1 },
    ]);
  });

  it('isolates cached counts strictly per tenant and enforces RBAC before cache lookup', async () => {
    // Warm ws_acme cache
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    // ws_acme user cannot access ws_other counts even if cached
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(403);

    // ws_other user receives only ws_other's counts
    const otherRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/counts')
      .set('Authorization', `Bearer ${otherReaderToken}`)
      .expect(200);

```

**Check this part.** expect(afterWrite.body.source).toBe('database'); expect(afterWrite.body.counts).toEqual([ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-redis-caching-0462-practice-2" type="testing-challenge" title="Verify the failure boundary in counts-cache.e2e.test.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/counts-cache.e2e.test.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 8 · expect(otherRes.body).toEqual({.** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
    expect(otherRes.body).toEqual({
      source: 'database',
      counts: [{ status: 'INDEXED', total: 1 }],
    });
  });

  it('coalesces 20 concurrent cold requests into a single PostgreSQL aggregation via singleflight', async () => {
    const querySpy = vi.spyOn(db, 'query');

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app.getHttpServer())
          .get('/api/v1/workspaces/ws_acme/counts')
          .set('Authorization', `Bearer ${acmeWriterToken}`)
          .expect(200),
      ),
    );

    const countsSqlCalls = querySpy.mock.calls.filter(([sql]) =>
      String(sql).includes('GROUP BY status'),
    );

    expect(countsSqlCalls.length).toBe(1);
    for (const res of responses) {
      expect(res.body.counts).toHaveLength(2);
    }
    querySpy.mockRestore();
  });
});

```

**Check this part.** expect(otherRes.body).toEqual({ counts: [{ status: 'INDEXED', total: 1 }], Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 8 · describe('Fail-Open Behavior When Redis Is Unreachable', () => {.** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
describe('Fail-Open Behavior When Redis Is Unreachable', () => {
  it('serves 200 OK from PostgreSQL without hanging when Redis port is closed', async () => {
    const originalUrl = process.env.REDIS_URL;
    const originalReconnect = process.env.REDIS_RECONNECT;
    process.env.REDIS_URL = 'redis://127.0.0.1:59999'; // Nothing listening here
    process.env.REDIS_RECONNECT = 'false';

    const ctx = await createTestApp();
    try {
      await ctx.db.query('TRUNCATE documents, sessions, memberships, users, workspaces RESTART IDENTITY CASCADE');
      const token = await seedWorkspaceUser(ctx.db, {
        workspaceId: 'ws_failopen',
        email: 'ops@acme.test',
        role: 'reader',
      });
      await ctx.db.query(
        `INSERT INTO documents (id, workspace_id, title, mime_type, status)
         VALUES ('00000000-0000-4000-8000-000000000201', 'ws_failopen', 'Resilient Doc', 'text/plain', 'INDEXED')`,
      );

      const start = performance.now();
      const res = await request(ctx.app.getHttpServer())
        .get('/api/v1/workspaces/ws_failopen/counts')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const elapsedMs = performance.now() - start;

```

**Check this part.** describe('Fail-Open Behavior When Redis Is Unreachable', () => { it('serves 200 OK from PostgreSQL without hanging when Redis port is closed', async () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 8 · expect(res.body).toEqual({.** Add this immediately after the preceding part in `test/counts-cache.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-redis-caching-0462
      expect(res.body).toEqual({
        source: 'database',
        counts: [{ status: 'INDEXED', total: 1 }],
      });
      // Must fail open rapidly, never hang for 30s!
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      await ctx.app.close();
      process.env.REDIS_URL = originalUrl;
      process.env.REDIS_RECONNECT = originalReconnect;
    }
  });
});
```

**Check this part.** expect(res.body).toEqual({ counts: [{ status: 'INDEXED', total: 1 }], Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-redis-caching-0462" file="test/counts-cache.e2e.test.ts" title="Complete counts-cache.e2e.test.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/counts-cache.e2e.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createTestApp, seedWorkspaceUser } from './helpers/test-app.js';
import { DatabaseService } from '../src/database/database.service.js';
import { RedisCacheService } from '../src/cache/redis-cache.service.js';
import { workspaceCountsKey } from '../src/cache/cache-keys.js';

describe('Workspace Counts Redis Caching (Milestone 7 Part 2)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let cache: RedisCacheService;
  let acmeWriterToken: string;
  let otherReaderToken: string;

  beforeAll(async () => {
    process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:56379';
    const ctx = await createTestApp();
    app = ctx.app;
    db = ctx.db;
    cache = app.get(RedisCacheService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await db.query('TRUNCATE documents, sessions, memberships, users, workspaces RESTART IDENTITY CASCADE');
    await cache.del(workspaceCountsKey('ws_acme'));
    await cache.del(workspaceCountsKey('ws_other'));

    acmeWriterToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_acme',
      email: 'writer@acme.test',
      role: 'writer',
    });
    otherReaderToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_other',
      email: 'reader@other.test',
      role: 'reader',
    });

    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status)
       VALUES
         ('00000000-0000-4000-8000-000000000101', 'ws_acme', 'Doc A', 'text/plain', 'INDEXED'),
         ('00000000-0000-4000-8000-000000000102', 'ws_acme', 'Doc B', 'text/plain', 'QUEUED'),
         ('00000000-0000-4000-8000-000000000103', 'ws_other', 'Other Doc', 'text/plain', 'INDEXED')`,
    );
  });

  it('serves cold read from database and warm read from Redis cache', async () => {
    expect(cache.isAvailable()).toBe(true);

    const first = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    expect(first.body).toEqual({
      source: 'database',
      counts: [
        { status: 'INDEXED', total: 1 },
        { status: 'QUEUED', total: 1 },
      ],
    });

    const second = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    expect(second.body).toEqual({
      source: 'cache',
      counts: [
        { status: 'INDEXED', total: 1 },
        { status: 'QUEUED', total: 1 },
      ],
    });
  });

  it('invalidates cached counts immediately when a new document is created', async () => {
    // Warm the cache
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    // Verify warm hit
    const warm = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);
    expect(warm.body.source).toBe('cache');

    // Create a new document (PENDING_UPLOAD) -> triggers cache invalidation
    await request(app.getHttpServer())
      .post('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .send({ title: 'Fresh Report', mimeType: 'text/plain' })
      .expect(201);

    // Next read MUST hit database and reflect the new PENDING_UPLOAD document
    const afterWrite = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    expect(afterWrite.body.source).toBe('database');
    expect(afterWrite.body.counts).toEqual([
      { status: 'INDEXED', total: 1 },
      { status: 'PENDING_UPLOAD', total: 1 },
      { status: 'QUEUED', total: 1 },
    ]);
  });

  it('isolates cached counts strictly per tenant and enforces RBAC before cache lookup', async () => {
    // Warm ws_acme cache
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(200);

    // ws_acme user cannot access ws_other counts even if cached
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/counts')
      .set('Authorization', `Bearer ${acmeWriterToken}`)
      .expect(403);

    // ws_other user receives only ws_other's counts
    const otherRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/counts')
      .set('Authorization', `Bearer ${otherReaderToken}`)
      .expect(200);

    expect(otherRes.body).toEqual({
      source: 'database',
      counts: [{ status: 'INDEXED', total: 1 }],
    });
  });

  it('coalesces 20 concurrent cold requests into a single PostgreSQL aggregation via singleflight', async () => {
    const querySpy = vi.spyOn(db, 'query');

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app.getHttpServer())
          .get('/api/v1/workspaces/ws_acme/counts')
          .set('Authorization', `Bearer ${acmeWriterToken}`)
          .expect(200),
      ),
    );

    const countsSqlCalls = querySpy.mock.calls.filter(([sql]) =>
      String(sql).includes('GROUP BY status'),
    );

    expect(countsSqlCalls.length).toBe(1);
    for (const res of responses) {
      expect(res.body.counts).toHaveLength(2);
    }
    querySpy.mockRestore();
  });
});

describe('Fail-Open Behavior When Redis Is Unreachable', () => {
  it('serves 200 OK from PostgreSQL without hanging when Redis port is closed', async () => {
    const originalUrl = process.env.REDIS_URL;
    const originalReconnect = process.env.REDIS_RECONNECT;
    process.env.REDIS_URL = 'redis://127.0.0.1:59999'; // Nothing listening here
    process.env.REDIS_RECONNECT = 'false';

    const ctx = await createTestApp();
    try {
      await ctx.db.query('TRUNCATE documents, sessions, memberships, users, workspaces RESTART IDENTITY CASCADE');
      const token = await seedWorkspaceUser(ctx.db, {
        workspaceId: 'ws_failopen',
        email: 'ops@acme.test',
        role: 'reader',
      });
      await ctx.db.query(
        `INSERT INTO documents (id, workspace_id, title, mime_type, status)
         VALUES ('00000000-0000-4000-8000-000000000201', 'ws_failopen', 'Resilient Doc', 'text/plain', 'INDEXED')`,
      );

      const start = performance.now();
      const res = await request(ctx.app.getHttpServer())
        .get('/api/v1/workspaces/ws_failopen/counts')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const elapsedMs = performance.now() - start;

      expect(res.body).toEqual({
        source: 'database',
        counts: [{ status: 'INDEXED', total: 1 }],
      });
      // Must fail open rapidly, never hang for 30s!
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      await ctx.app.close();
      process.env.REDIS_URL = originalUrl;
      process.env.REDIS_RECONNECT = originalReconnect;
    }
  });
});
```
::::
Run the test suite:

```bash
npx vitest run test/counts-cache.e2e.test.ts
```

### Expected Output

```text
 ✓ test/counts-cache.e2e.test.ts (5 tests) 380ms
   ✓ Workspace Counts Redis Caching (Milestone 7 Part 2) > serves cold read from database and warm read from Redis cache
   ✓ Workspace Counts Redis Caching (Milestone 7 Part 2) > invalidates cached counts immediately when a new document is created
   ✓ Workspace Counts Redis Caching (Milestone 7 Part 2) > isolates cached counts strictly per tenant and enforces RBAC before cache lookup
   ✓ Workspace Counts Redis Caching (Milestone 7 Part 2) > coalesces 20 concurrent cold requests into a single PostgreSQL aggregation via singleflight
   ✓ Fail-Open Behavior When Redis Is Unreachable > serves 200 OK from PostgreSQL without hanging when Redis port is closed

 Test Files  1 passed (1)
      Tests  5 passed (5)
```

---

## Troubleshooting and Debugging Guide

- **Vitest hangs after tests print `passed`:** Almost always an open Redis socket or reconnection timer! Verify `app.close()` is called in `afterAll`, and verify `onApplicationShutdown()` sets `this.isShuttingDown = true` and calls `quit()` / `destroy()`.
- **Second `GET /counts` still returns `source: 'database'`:** Check that `REDIS_URL=redis://127.0.0.1:56379` is loaded in your environment and `docker compose ps` shows `redis` healthy. You can inspect live keys inside Redis with `docker compose exec redis redis-cli KEYS 'flow:*'` (fine in local dev, never in production!) and check remaining TTL with `TTL flow:counts:ws_acme`.
- **Node.js crashes with `Unhandled 'error' event` when stopping Redis:** Confirm `this.client.on('error', ...)` is attached *before* `this.client.connect()` is called.
- **Counts look stale right after ingestion finishes:** Check that `IngestionWorker` calls `this.cache.del(workspaceCountsKey(job.workspaceId))` *after* the `UPDATE documents SET status = 'INDEXED'` transaction commits—and verify `workspaceId` was selected in the job-leasing `RETURNING` clause.

---

## Independent Implementation Challenges

1. **TTL Jitter:** Modify `setJson` to accept an optional `jitterSeconds` parameter and add a random `0..jitterSeconds` offset so concurrent tenants never expire synchronously.
2. **Cache Metrics Counters:** Track `cacheHits`, `cacheMisses`, `cacheErrors`, and `singleflightCoalesced` counters inside `RedisCacheService` and expose a `getStats()` snapshot method (we will wire these into `/metrics` in Module 9).
3. **Live Outage Drill:** Start DocuFlow locally, hit `GET /counts` twice (`database`, then `cache`), run `docker compose stop redis`, hit `GET /counts` again (confirm instant `200 OK` with `source: 'database'`), then run `docker compose start redis` and verify automatic recovery back to `source: 'cache'` once `reconnectStrategy` reconnects!

---

## Acceptance Criteria Checklist

- [ ] `compose.yaml` runs Redis 7 on `127.0.0.1:56379` with `maxmemory 128mb`, `allkeys-lru`, and persistence disabled.
- [ ] `RedisCacheService` configures `disableOfflineQueue: true`, `connectTimeout: 500`, safe `'error'` listener, in-process singleflight coalescing, and clean `onApplicationShutdown()` teardown.
- [ ] `GET /api/v1/workspaces/:workspaceId/counts` enforces `WorkspaceAccessGuard`, uses key `flow:counts:<workspaceId>` with 10s TTL, and returns `{ source: 'cache' | 'database', counts }`.
- [ ] Document mutations and ingestion state transitions explicitly invalidate `flow:counts:<workspaceId>` after PostgreSQL commit.
- [ ] All 5 Vitest tests pass, proving cache hit, immediate invalidation, cross-tenant isolation, singleflight coalescing, and sub-second fail-open degradation when Redis is down.

---

## References and Further Reading

- [node-redis Client Configuration & Error Handling](https://github.com/redis/node-redis/blob/master/docs/client-configuration.md)
- [Redis Memory Optimization & Eviction Policies](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/)
- [NestJS Lifecycle Events (`OnModuleInit`, `OnApplicationShutdown`)](https://docs.nestjs.com/fundamentals/lifecycle-events)
