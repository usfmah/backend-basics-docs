## What We Are Building in This Lesson & Why

**Where We Left Off:** In Lesson 24, you moved DocuFlow's workspaces and documents into PostgreSQL so your data safely survives server restarts. That was a huge milestone! However, notice what happens right now whenever a user loads their dashboard or uploads a file: **every single request** to check a workspace's settings and storage quota (`GET /api/v1/workspaces/:workspaceId`) hits PostgreSQL on disk—even though workspace metadata barely ever changes.

In [Lesson 25 — Concepts](/lesson/25-concepts), Sriniously showed how placing an in-memory key-value store like **Redis** in front of PostgreSQL eliminates repetitive disk queries, how **Cache-Aside (Lazy Caching)** pairs with **TTLs** and **explicit invalidation**, and why **LRU eviction** keeps memory from ever overflowing.

Today, you will add **Redis** to DocuFlow for the very first time! If you have never touched Redis or `redis-cli` before, don't worry—we will introduce every concept in plain English and test it live in your terminal before writing a single line of TypeScript:

1. Start a local **Redis 7** container in Docker Compose with a safe memory cap (`128mb`) and `allkeys-lru` eviction.
2. Build a reusable, **fail-open** `RedisCacheService` in your Data Access Layer.
3. Add **Cache-Aside caching (with TTL + random jitter)** to `GET /api/v1/workspaces/:workspaceId`, returning an `X-Cache: HIT | MISS | BYPASS` header so you can see caching in action.
4. Add **explicit cache invalidation (`DEL`)** whenever a workspace's quota or document storage usage changes, and prove DocuFlow stays online even if Redis stops.

> [!IMPORTANT]
> **Stay on Schedule:** Do **not** install BullMQ background queues (Lesson 28) or Elasticsearch (Lesson 30) yet. In this lesson, Redis is purely your fast caching layer.

---

## Plain-English Primer: Redis, `redis-cli`, and Cache-Aside

If you have never used **Redis** before, here is the simplest way to picture it:

1. **Redis (Port `6379`) = A Lightning-Fast Sticky-Note Board in RAM:** Imagine PostgreSQL is your heavy-duty filing cabinet down the hall. Redis is a whiteboard right on your desk. Instead of SQL tables and rows, Redis stores simple **keys** and **values** (usually JSON strings or counters) directly in memory—so lookups take microseconds instead of milliseconds.
2. **`redis-cli`:** Just like `psql` lets you talk to PostgreSQL from the terminal, `redis-cli` lets you step directly into Redis to run commands like `PING`, `SET`, `GET`, `TTL`, `DEL`, and `MONITOR`.
3. **Cache-Aside (Lazy Caching):** This is the #1 caching pattern in backend engineering:
   - First, check the desk whiteboard (Redis). If the sticky note is there -> **Cache HIT!** Return it immediately without walking to PostgreSQL.
   - If the sticky note isn't there -> **Cache MISS!** Fetch the data from PostgreSQL, stick a fresh copy on Redis with an expiration timer (**TTL**), and return it.
4. **TTL + Jitter & `allkeys-lru`:**
   - **TTL (Time-To-Live):** An automatic countdown timer (e.g., `300` seconds) after which Redis deletes the key so stale data can't live forever.
   - **Jitter:** Adding a small random offset (like `0–15` extra seconds) to the TTL so thousands of keys don't all expire at the exact same second and stampede PostgreSQL.
   - **`allkeys-lru` (Least Recently Used):** Tells Redis: *"If your 128 MB of RAM fills up, quietly throw away the oldest unused sticky notes instead of crashing."*
5. **Fail-Open Fallback:** Redis is a speed booster, **never** your source of truth. If Redis crashes or restarts, DocuFlow should log a warning and fall back to PostgreSQL so users still get `200 OK` instead of a broken `500` page!

> [!TIP]
> **Read the Official Docs (5–10 minutes):** Bookmark and skim these official guides before you start coding:
> - [Redis Official Documentation & Quick Start](https://redis.io/docs/latest/) — Core commands (`GET`, `SET`, `EX`, `DEL`, `TTL`) and data types.
> - [Redis Key Eviction (`maxmemory-policy`)](https://redis.io/docs/latest/operate/oss_and_stack/reference/eviction/) — How `allkeys-lru` prevents out-of-memory errors.
> - [NestJS Caching Techniques](https://docs.nestjs.com/techniques/caching) & [ioredis Docs](https://github.com/redis/ioredis) — How NestJS integrates caching and how `ioredis` connects to Redis.

---

## Requirements & Expected Behavior

Your Redis caching layer in `docuflow/` must satisfy all five requirements:

| Requirement | Expected Behavior |
|---|---|
| **Bounded RAM + LRU** | Redis 7 runs with `--maxmemory 128mb --maxmemory-policy allkeys-lru`. |
| **Clean Key Naming** | Every workspace cache key follows the deterministic, versioned format: `docuflow:v1:workspace:{workspaceId}:meta`. |
| **Cache-Aside Read Path** | First `GET /api/v1/workspaces/:workspaceId` queries Postgres, stores JSON in Redis (`TTL = 300s + jitter`), and sets `X-Cache: MISS`. Repeat reads skip Postgres and set `X-Cache: HIT`. |
| **Write-Time Invalidation** | Updating workspace settings or creating/deleting a document deletes `docuflow:v1:workspace:{workspaceId}:meta` **after** the PostgreSQL write commits. |
| **Fail-Open Resilience** | Stopping Redis (`docker compose stop redis`) does **not** break DocuFlow—`GET /api/v1/workspaces/:workspaceId` falls back cleanly to Postgres and returns `200 OK` with `X-Cache: BYPASS`. |

---

## Step-by-Step Implementation Guidance

### Step 1 — Start Redis 7 via Docker Compose & Explore `redis-cli`

Add a `redis` service right next to `postgres` in your `docker-compose.yml`:

```yaml
  redis:
    image: redis:7-alpine
    container_name: docuflow-redis
    command: ["redis-server", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru"]
    ports:
      - "6379:6379"
```

Start Redis and install `ioredis` (the standard TypeScript/Node.js Redis client):

```bash
docker compose up -d redis
npm install ioredis
```

Now play with **`redis-cli`** for 60 seconds so Redis feels completely familiar:

```bash
docker exec -it docuflow-redis redis-cli
```

Inside the `127.0.0.1:6379>` prompt, try:
```text
PING
# -> PONG
SET greeting "hello docuflow" EX 30
# -> OK
GET greeting
# -> "hello docuflow"
TTL greeting
# -> (integer) 26   (counts down to 0, then auto-deletes!)
CONFIG GET maxmemory-policy
# -> 1) "maxmemory-policy"  2) "allkeys-lru"
exit
```

### Step 2 — Worked Example (Line-by-Line): Build `RedisCacheService`

Let's write one clean, reusable service that handles JSON serialization, TTL jitter, and fail-open error handling so the rest of your app stays super simple. Create `src/cache/redis-cache.service.ts` (and export it from a `@Global()` `CacheModule` imported in `AppModule`):

```typescript
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

@Injectable()
export class RedisCacheService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisCacheService.name);
  private readonly client: Redis;

  constructor() {
    this.client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      enableOfflineQueue: false, // Fail fast instead of hanging requests when Redis is down
    });

    this.client.on('error', (err) => {
      this.logger.warn(`Redis connection error (failing open): ${err.message}`);
    });
  }

  async getJson<T>(key: string): Promise<{ value: T | null; available: boolean }> {
    try {
      const raw = await this.client.get(key);
      return { value: raw ? (JSON.parse(raw) as T) : null, available: true };
    } catch (err) {
      this.logger.warn(`Cache GET failed for ${key}: ${(err as Error).message}`);
      return { value: null, available: false };
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    try {
      const jitter = Math.floor(Math.random() * 16); // 0–15s random jitter
      await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds + jitter);
    } catch (err) {
      this.logger.warn(`Cache SET failed for ${key}: ${(err as Error).message}`);
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.client.del(key);
    } catch (err) {
      this.logger.warn(`Cache DEL failed for ${key}: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }
}
```

**What each piece does (line by line):**
- `enableOfflineQueue: false` + `maxRetriesPerRequest: 1`: By default, if Redis goes down, `ioredis` queues up commands and makes your HTTP requests hang. Turning off the offline queue lets `getJson()` fail immediately in a few milliseconds so DocuFlow can fall back to PostgreSQL!
- `getJson<T>()`: Wraps `client.get(key)` in a `try/catch`. If Redis is healthy, it returns `{ value, available: true }`. If Redis is down, it logs a warning and returns `{ value: null, available: false }` so the caller knows to set `X-Cache: BYPASS`.
- `setJson()`: Adds `0–15` seconds of random jitter to `ttlSeconds` and uses Redis's `'EX'` flag to set the expiration in one atomic command.
- `onModuleDestroy()`: Cleanly closes the Redis socket when NestJS shuts down.

### Step 3 — Now Your Turn: Wire Cache-Aside into `WorkspacesService`

Inject `RedisCacheService` into `src/workspaces/workspaces.service.ts` alongside your PostgreSQL repository, and implement `getWorkspaceSummary(workspaceId)`:

1. Build the deterministic key: `` `docuflow:v1:workspace:${workspaceId}:meta` ``.
2. Call `const { value: cached, available } = await this.cache.getJson<WorkspaceSummary>(key)`.
   - If `cached` is found, immediately return `{ data: cached, cacheStatus: 'HIT' }`—zero SQL queries executed!
3. On a miss (or if Redis is unavailable), fetch the workspace from PostgreSQL (`workspacesRepo.findByIdOrThrow(workspaceId)`) and compute `remainingBytes = planQuotaBytes - usedBytes`.
4. If `available` is `true`, save the summary in Redis with `await this.cache.setJson(key, summary, 300)` and return `{ data: summary, cacheStatus: 'MISS' }`. Otherwise return `{ data: summary, cacheStatus: 'BYPASS' }`.
5. In `WorkspacesController`, use `@Res({ passthrough: true }) res: Response` to set `res.setHeader('X-Cache', result.cacheStatus)` and return `result.data`.

### Step 4 — Now Your Turn: Invalidate the Cache After Writes

Whenever a mutation changes workspace metadata or `used_bytes`—such as `PATCH /api/v1/workspaces/:workspaceId`, `POST .../documents`, or `DELETE .../documents/:id`—delete the cached key:

```typescript
await this.cache.del(`docuflow:v1:workspace:${workspaceId}:meta`);
```

> [!WARNING]
> **Order Matters!** Always commit the PostgreSQL write **first**, and delete the Redis key **second**. If you delete the cache *before* PostgreSQL finishes saving, another request arriving in between could read the old value from Postgres and put stale data right back into Redis!

---

## Exercises & Independent Challenges

### Exercise 1 — Build a Simple Redis IP Rate Limiter (Sriniously's Use Case #4)
Create a lightweight NestJS middleware that protects DocuFlow from spammy traffic:
- Read the client IP (`req.headers['x-forwarded-for']` or `req.ip`).
- Build a per-minute key like `docuflow:v1:ratelimit:{ip}:{currentMinute}`.
- Increment it in Redis with `INCR` (and set `EXPIRE 60` when the count equals `1`).
- If the count exceeds `30` requests in a minute, return `HTTP 429 Too Many Requests` with a `Retry-After: 60` header!

### Exercise 2 — Watch Redis Work Live with `MONITOR`
Open two terminals side by side:
- In Terminal 1, run `docker exec -it docuflow-redis redis-cli MONITOR`.
- In Terminal 2, send 3 `GET` requests, 1 `PATCH` request, and 1 more `GET` request to `/api/v1/workspaces/<workspace-id>`.
Watch the exact `GET`, `SET ... EX`, and `DEL` commands stream across Terminal 1 in real time!

---

## Testing & Verification Instructions

Run these commands with your NestJS server running (with TypeORM SQL logging enabled so you can watch SQL queries disappear on cache hits!):

```bash
# 1. First request -> expect X-Cache: MISS (and a SQL SELECT in NestJS logs)
curl -i http://localhost:3000/api/v1/workspaces/<workspace-uuid>

# 2. Second request -> expect X-Cache: HIT (and ZERO SQL SELECTs in NestJS logs!)
curl -i http://localhost:3000/api/v1/workspaces/<workspace-uuid>

# 3. Inspect the live key and its countdown timer inside Redis
docker exec -it docuflow-redis redis-cli GET "docuflow:v1:workspace:<workspace-uuid>:meta"
docker exec -it docuflow-redis redis-cli TTL "docuflow:v1:workspace:<workspace-uuid>:meta"
# Expected: JSON workspace summary and a TTL between ~290 and 315 seconds.

# 4. Update the workspace (or create/delete a document), then fetch again:
curl -i http://localhost:3000/api/v1/workspaces/<workspace-uuid>
# Expected: X-Cache: MISS and fresh updated values (no stale cache!).

# 5. Test fail-open resilience by stopping Redis completely:
docker compose stop redis
curl -i http://localhost:3000/api/v1/workspaces/<workspace-uuid>
# Expected: HTTP 200 OK with X-Cache: BYPASS (served from Postgres, warning logged in NestJS)

# 6. Bring Redis back up:
docker compose start redis
```

---

## Acceptance Criteria

- [ ] Redis 7 runs via Docker Compose with `--maxmemory 128mb --maxmemory-policy allkeys-lru` verified in `redis-cli`.
- [ ] `RedisCacheService` encapsulates all Redis calls with versioned keys (`docuflow:v1:workspace:{workspaceId}:meta`) and TTL + random jitter.
- [ ] `GET /api/v1/workspaces/:workspaceId` returns `X-Cache: MISS` on the first request and `X-Cache: HIT` (with zero SQL queries) on subsequent requests.
- [ ] Updating a workspace or creating/deleting a document invalidates the cache key **after** PostgreSQL commits.
- [ ] Stopping Redis does not crash DocuFlow—reads fail open cleanly to PostgreSQL and return `200 OK` with `X-Cache: BYPASS`.
- [ ] I completed Exercise 1 (Redis rate limiter) or Exercise 2 (`redis-cli MONITOR`), skimmed the [Redis Docs](https://redis.io/docs/latest/), and committed my work.
