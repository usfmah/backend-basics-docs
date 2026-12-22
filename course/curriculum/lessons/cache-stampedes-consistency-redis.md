## Prerequisites and Learning Objectives

::::visualization{id="trace-cache-stampede" kind="cache" title="A synchronized expiry creates a cache stampede"}
::::

Before starting this lesson, review [Caching Fundamentals, Cache-Aside, TTL, Eviction, and Invalidation](/lesson/caching-fundamentals-invalidation), [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop), and [Redis-Backed Queues, BullMQ Internals, Concurrency, and Crash Recovery](/lesson/redis-queues-bullmq-architecture).

By the end of this lesson, you will be able to:

- Explain how a **cache stampede (thundering herd)** occurs when a hot key expires and why it can take down a healthy PostgreSQL primary.
- Implement and compare four stampede defenses: **in-process singleflight request coalescing**, **distributed mutex locks**, **Probabilistic Early Expiration (XFetch)**, and **stale-while-revalidate (SWR)**.
- Describe Redis's **single-threaded command event loop**, core data structures (**Strings, Hashes, Sets, Sorted Sets**), and persistence engines (**RDB snapshots vs AOF**).
- Explain why a cache **must fail open**, and configure the Node.js `redis` client (`disableOfflineQueue: true`, bounded `connectTimeout`) so a Redis crash or network blackhole never breaks core API reads.
- Run a local Node.js 24 experiment proving how singleflight collapses 100 concurrent cache misses into a single database query.

---

## The Motivating Engineering Problem: When a Single Expiration Melts the Database

Suppose DocuFlow caches `flow:counts:ws_enterprise` with a 10-second TTL. That workspace has 400 concurrent users whose dashboards hit `/counts` at 200 requests per second. The underlying PostgreSQL `GROUP BY` query takes 250 ms under load.

For 10 full seconds, everything looks effortless: Redis serves 2,000 requests at <1 ms each, and PostgreSQL CPU sits at 5%.

At `t = 10.000s`, the TTL expires.

During the 250 ms it takes the very first cache-miss request to query PostgreSQL and write the result back to Redis, **49 more requests** arrive for the exact same key. Every single one sees a cache miss. Every single one fires the exact same heavy `GROUP BY` query at PostgreSQL simultaneously.

Now PostgreSQL has 50 identical expensive aggregations competing for CPU and connections. Query latency stretches from 250 ms to 2,000 ms. During those 2,000 ms, **400 more requests** arrive, all miss the cache, and all pile into the connection pool queue. Within seconds, the database pool is exhausted, health checks fail, and the entire platform goes down—all because one hot key expired!

This failure mode is called a **Cache Stampede** (or **Thundering Herd**).

```mermaid
sequenceDiagram
    participant C1 as "Request 1"
    participant C2 as "Request 2..50"
    participant Redis as "Redis Cache"
    participant DB as "PostgreSQL"

    Note over Redis: "t = 10.000s: flow:counts:ws_enterprise EXPIRES"
    C1->>Redis: "GET flow:counts:ws_enterprise -> MISS"
    C2->>Redis: "49x GET flow:counts:ws_enterprise -> 49x MISS"
    C1->>DB: "SELECT status, count(*) ... (250ms)"
    C2->>DB: "49x identical SELECT queries simultaneously!"
    Note over DB: "CPU 100% -> Pool exhausted -> Cascading outage"
```

---

## Four Defenses Against Cache Stampedes

Preventing stampedes requires ensuring that when a hot key is missing or about to expire, **only one caller recomputes it** (or recomputes it *before* expiration) while other callers wait or receive slightly stale data.

### Defense 1: In-Process Request Coalescing (Singleflight)

**Singleflight** (popularized by Go's `golang.org/x/sync/singleflight`) deduplicates concurrent in-flight computations for the same key *inside a single Node.js process*.

The mechanism is astonishingly clean in JavaScript because `Promise` objects can be awaited by many callers simultaneously:

1. Maintain a `Map<string, Promise<T>>` named `inFlight`.
2. When a cache miss occurs for `key`, check if `inFlight.has(key)`.
3. If yes, simply `return inFlight.get(key)`—do **not** run the database query again!
4. If no, start the database query + cache-fill `Promise`, store it in `inFlight.set(key, promise)`, and attach a `finally` handler that deletes `key` from `inFlight` as soon as the promise settles (resolves *or* rejects).

```mermaid
sequenceDiagram
    participant C1 as "Request 1 (Leader)"
    participant C2 as "Requests 2..50 (Followers)"
    participant SF as "Singleflight Map (inFlight)"
    participant DB as "PostgreSQL"

    C1->>SF: "run('flow:counts:ws_1', load)"
    SF->>DB: "1x SELECT status, count(*)"
    C2->>SF: "49x run('flow:counts:ws_1', load)"
    Note over SF: "Key already in-flight -> return same Promise"
    DB-->>SF: "Result rows"
    SF-->>C1: "Resolve with rows"
    SF-->>C2: "All 49 followers resolve with same rows"
    Note over SF: "finally: inFlight.delete('flow:counts:ws_1')"
```

**Trade-offs:**
- **Zero extra network hops** and **zero distributed lock complexity**.
- Collapses $N$ concurrent misses per Node.js instance into **1** DB query.
- **Limitation:** It is per-process. If you run 8 API replicas behind a load balancer, a hot key expiration can still cause at most 8 concurrent DB queries (1 per replica)—which is usually tiny compared to 500 uncoalesced queries, making singleflight the best default first line of defense!
- **Watch out for shared mutable objects:** If followers mutate the returned JS object in place, they corrupt each other's responses. Treat resolved payloads as immutable (or clone before mutating).

### Defense 2: Distributed Mutex Locks in Redis

If recomputing a single key takes several seconds and you run 50 API replicas (so even 50 simultaneous DB queries is too many), you can coordinate across processes with a short-lived Redis lock:

1. On a cache miss, attempt `SET lock:flow:counts:ws_1 <uniqueToken> NX PX 3000` (set only if not exists, expire after 3 seconds).
2. **Winner (`OK`):** Queries PostgreSQL, populates the cache key, and releases the lock safely with a Lua compare-and-delete script (so a slow winner never deletes another process's newer lock).
3. **Losers (`null`):** Sleep briefly (e.g., 30–50 ms with jitter) and retry `GET` from Redis—either finding the freshly populated value or eventually falling back to DB if the winner crashed.

**Trade-offs:** Limits DB work to 1 query cluster-wide, but adds latency for losers (polling sleep), lock-timeout tuning risks, and complexity when Redis itself is degraded.

### Defense 3: Probabilistic Early Expiration (XFetch)

Both singleflight and mutex locks still block callers *after* the key expires. What if you refresh hot keys **just before** they expire so nobody ever sees a cold miss?

The **XFetch** algorithm (Vattani, Chierichetti, and Lowenstein, VLDB 2015) achieves this with zero background schedulers and zero locks. Alongside each cached value, you store two small numbers:
- `delta`: how many milliseconds it took to recompute the value from the database.
- `expiry`: the wall-clock timestamp when the key expires.

On every cache hit, the caller evaluates:

$$\text{now} - \Delta \cdot \beta \cdot \ln(\text{rand}(0, 1)) \ge \text{expiry}$$

Look at why this math is so clever:
- $\text{rand}(0, 1) \in (0, 1)$, so $\ln(\text{rand})$ is always **negative**, making $-\Delta \cdot \beta \cdot \ln(\text{rand})$ a **positive** random lookahead window.
- When `expiry` is still far away, the probability of triggering early refresh is nearly zero.
- As `now` approaches `expiry`, the probability smoothly climbs toward 1.
- Because the formula multiplies by `delta` (recomputation cost), **more expensive queries start refreshing earlier**!
- Because $\beta$ (typically `1.0`) tunes aggressiveness and each request rolls independently, **one lucky caller** wins the early refresh and updates Redis *while every other caller still gets an instant cache hit*!

### Defense 4: Stale-While-Revalidate (SWR)

Store a **logical freshness timestamp** (`freshUntil`) inside the cached JSON that is shorter than Redis's **physical TTL** (`EX`). For example, `freshUntil = now + 10s`, while Redis `EX = 60s`:
- For seconds `0..10`: Serve cached data immediately (fresh hit).
- For seconds `10..60`: Return the slightly stale cached data **immediately** (sub-millisecond latency!), and kick off a singleflight background refresh to update Redis asynchronously.
- After 60s of zero traffic: Redis evicts the key naturally.

SWR delivers **zero-latency-spike** reads for hot keys, at the cost of serving briefly stale data to the one caller that triggers the background refresh.

---

## Redis Internals: Why It Is Fast and How It Fails

To operate Redis safely in production, you must understand how it executes commands, stores data in memory, and writes to disk.

### The Single-Threaded Command Event Loop

Unlike PostgreSQL (which spawns a separate OS process per client connection and runs queries across many CPU cores in parallel), Redis executes **all data-structure commands on a single main thread** driven by an I/O multiplexing event loop (`epoll` on Linux, `kqueue` on macOS)—conceptually very similar to the Node.js event loop you learned in [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop).

(Modern Redis 6+/7+ can offload socket read/write parsing to optional I/O threads, but command execution on the in-memory dictionary remains strictly single-threaded.)

Why does this design handle **100,000+ operations per second** on a single core?
1. **Zero lock contention:** Because only one thread touches hash tables, skiplists, and strings, Redis needs no mutexes or fine-grained row locks—every command executes atomically.
2. **Pure RAM access:** No disk page seeks on the read/write path.
3. **Simple, compact C data structures:** Highly cache-friendly memory encodings (like `listpack` for small hashes and sorted sets).

**The critical operational consequence:** Because one thread serves every client, **a single slow $O(N)$ command freezes the entire Redis server for every connected service!**
- **Never run `KEYS *` in production:** It scans the entire keyspace in one blocking call. Use cursor-based `SCAN` in small batches instead.
- **Avoid huge collections:** Running `SMEMBERS` on a 500,000-element set or `LRANGE 0 -1` on a massive list blocks all other requests while Redis serializes megabytes onto one socket.

### Core Redis Data Structures

| Data Type | Internal Representation | Common Commands | Typical Backend Use Cases |
| :--- | :--- | :--- | :--- |
| **String** | Binary-safe byte array (up to 512 MB), or integer | `GET`, `SET EX`, `INCR`, `MGET`, `SET NX PX` | Cached JSON blobs (`flow:counts:<ws>`), rate-limit counters, distributed locks |
| **Hash** | Field-value map (`listpack` or hash table) | `HGET`, `HSET`, `HGETALL`, `HINCRBY` | Structured objects where you read/update individual fields (e.g., per-status counts) |
| **Set** | Unordered unique string collection | `SADD`, `SREM`, `SISMEMBER`, `SCARD` | Unique active tags, deduplication sets, online user sets |
| **Sorted Set (ZSET)** | Hash table + Skiplist ordered by float `score` | `ZADD`, `ZRANGE`, `ZRANGEBYSCORE`, `ZREM` | Sliding-window rate limiters, delayed job timers (BullMQ), leaderboards |

### Persistence: RDB Snapshots vs AOF (and Pure Cache Mode)

Redis lives in volatile RAM. When you use Redis for durable queues (like BullMQ), you configure persistence; when you use Redis purely as a **disposable cache**, persistence choices change dramatically.

1. **RDB (Redis Database Snapshots):** Periodically calls the Linux `fork()` syscall to create a child process that writes a compact point-in-time binary snapshot (`dump.rdb`) to disk. Thanks to OS **Copy-on-Write (CoW)** memory pages, the parent continues serving traffic—*however*, if your write rate is high during the fork, dirty memory pages are duplicated, potentially **doubling Redis RAM usage** and causing latency spikes during `fork()` itself. Recovery is fast, but you lose all writes since the last snapshot (minutes).
2. **AOF (Append-Only File):** Logs every write command sequentially (like a database WAL). Controlled by `appendfsync`:
   - `always`: `fsync` every command (safest, slowest).
   - `everysec` (default): `fsync` once per second (lose at most ~1s on crash, great balance).
   - `no`: OS decides when to flush.
   Redis periodically compacts the AOF in the background (`BGREWRITEAOF`) so the log doesn't grow forever.
3. **Persistence Disabled (Pure Cache):** For DocuFlow's workspace count cache, PostgreSQL is already the durable source of truth. Disabling both RDB and AOF (`save ""`, `appendonly no`) eliminates `fork()` latency spikes, halves peak memory risk, and prevents booting up with stale cached data after a restart. **Never mix a no-persistence cache instance with a durable BullMQ queue instance!**

---

## Designing a Fail-Open Cache

A golden rule of resilient backend architecture:

> **A cache failure must degrade latency, never availability.**

If Redis crashes, restarts, or suffers a network partition while PostgreSQL is completely healthy, DocuFlow's `/counts` endpoint **must continue returning `200 OK`** directly from PostgreSQL (`{ source: "database", counts: [...] }`).

Why do naive Redis integrations accidentally turn a Redis outage into a total API outage? Look at the default behavior of Node.js Redis clients (`redis` / `ioredis`):

1. **Offline command queueing (the silent killer):** By default, when the TCP socket to Redis disconnects, `node-redis` **buffers every `client.get()` and `client.set()` call in an in-memory offline queue**, waiting for reconnection. Every incoming HTTP request now hangs forever awaiting `redis.get(...)` until the HTTP server times out (30+ seconds) or Node.js runs out of RAM!
2. **Long connect timeouts and infinite reconnect loops:** Default OS TCP connect timeouts can stall for 30–75 seconds when packets are silently dropped by a firewall.
3. **Unhandled `'error'` events:** In Node.js, an `EventEmitter` emitting an `'error'` event with no listener **crashes the entire Node.js process** with an uncaught exception!

```mermaid
flowchart TD
    Req["GET /api/v1/workspaces/:ws/counts"] --> Guard["WorkspaceAccessGuard (Live Postgres Auth)"]
    Guard --> Check{"Redis client open?"}
    Check -->|"Yes"| TryGet["redis.get(key) with disableOfflineQueue: true"]
    TryGet -->|"Hit (non-null)"| RetCache["Return 200 { source: 'cache', counts }"]
    TryGet -->|"Miss OR Error caught"| QueryDB["Query PostgreSQL (Singleflight)"]
    Check -->|"No (Disconnected)"| QueryDB
    QueryDB --> TrySet["Best-effort redis.set(key, val, EX: 10).catch(() => {})"]
    TrySet --> RetDB["Return 200 { source: 'database', counts }"]
```

### Mandatory Fail-Open Client Settings (`redis` v4/v5)

```ts
const client = createClient({
  url: process.env.REDIS_URL,
  disableOfflineQueue: true, // Reject immediately instead of hanging requests when disconnected
  socket: {
    connectTimeout: 500,     // Fail fast in 500ms if Redis is unreachable
    reconnectStrategy: (retries) => {
      // Bounded exponential backoff so Redis recovers automatically once back online
      return Math.min(retries * 200, 3_000);
    },
  },
});

// REQUIRED: Prevent unhandled 'error' event from crashing Node.js
client.on('error', (err) => {
  logger.warn({ err: err.message }, 'Redis cache unavailable; failing open to database');
});
```

Every `get`, `set`, and `del` call must be wrapped in error handling (or a dedicated `RedisCacheService` wrapper) that catches Redis errors, logs/increments a metric, and returns `null` / `void` immediately so the request proceeds cleanly to PostgreSQL.

---

## Executable Local Experiment: Singleflight Stampede Defense and XFetch

Let's simulate 100 concurrent clients hitting an expired hot key against a slow PostgreSQL query (120 ms), comparing **naive Cache-Aside** against **Singleflight Request Coalescing**, and also verifying **XFetch** early-refresh probabilities.

- **Filename:** `singleflight-stampede.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node singleflight-stampede.mjs`

**Build `cache-stampedes-consistency-redis-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · singleflight-stampede.mjs.** Add this immediately after the preceding part in `cache-stampedes-consistency-redis-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-cache-stampedes-consistency-redis-0225
// singleflight-stampede.mjs
// Run: node singleflight-stampede.mjs

class Singleflight {
  constructor() {
    this.inFlight = new Map();
  }

  async do(key, fn) {
    const existing = this.inFlight.get(key);
    if (existing) {
      return { value: await existing, shared: true };
    }

    const promise = (async () => fn())();
    this.inFlight.set(key, promise);

    try {
      const value = await promise;
      return { value, shared: false };
    } finally {
      this.inFlight.delete(key);
    }
  }
}

```

**Check this part.** singleflight-stampede.mjs Run: node singleflight-stampede.mjs Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-cache-stampedes-consistency-redis-0225-practice-1" type="testing-challenge" title="Verify the failure boundary in cache-stampedes-consistency-redis-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `cache-stampedes-consistency-redis-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · Simulated slow PostgreSQL query that gets even slower under concurrency.** Add this immediately after the preceding part in `cache-stampedes-consistency-redis-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-cache-stampedes-consistency-redis-0225
// Simulated slow PostgreSQL query that gets even slower under concurrency
function createMockDb() {
  let totalQueries = 0;
  let activeQueries = 0;
  let peakConcurrency = 0;

  return {
    async queryCounts(workspaceId) {
      totalQueries++;
      activeQueries++;
      peakConcurrency = Math.max(peakConcurrency, activeQueries);

      // Simulate contention: base 80ms + 2ms per concurrent query
      const latencyMs = 80 + activeQueries * 2;
      await new Promise((resolve) => setTimeout(resolve, latencyMs));

      activeQueries--;
      return { workspaceId, counts: [{ status: 'INDEXED', total: 420 }], latencyMs };
    },
    stats() {
      return { totalQueries, peakConcurrency };
    },
  };
}

```

**Check this part.** Simulated slow PostgreSQL query that gets even slower under concurrency function createMockDb() { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · async function runStampedeScenario(useSingleflight) {.** Add this immediately after the preceding part in `cache-stampedes-consistency-redis-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-cache-stampedes-consistency-redis-0225
async function runStampedeScenario(useSingleflight) {
  const cache = new Map(); // Empty = hot key just expired
  const db = createMockDb();
  const sf = new Singleflight();
  const key = 'flow:v1:counts:ws_enterprise';
  const concurrency = 100;

  const start = performance.now();

  const fetchCounts = async () => {
    const cached = cache.get(key);
    if (cached) return { source: 'cache', data: cached, shared: false };

    if (!useSingleflight) {
      const data = await db.queryCounts('ws_enterprise');
      cache.set(key, data);
      return { source: 'database', data, shared: false };
    }

    const { value, shared } = await sf.do(key, async () => {
      // Double-check cache inside leader in case another leader just finished
      const recheck = cache.get(key);
      if (recheck) return recheck;
      const data = await db.queryCounts('ws_enterprise');
      cache.set(key, data);
      return data;
    });

    return { source: shared ? 'coalesced' : 'database', data: value, shared };
  };

```

**Check this part.** async function runStampedeScenario(useSingleflight) { const cache = new Map(); // Empty = hot key just expired Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-cache-stampedes-consistency-redis-0225-practice-2" type="testing-challenge" title="Verify the failure boundary in cache-stampedes-consistency-redis-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `cache-stampedes-consistency-redis-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · Fire 100 concurrent requests at the exact instant the key expires.** Add this immediately after the preceding part in `cache-stampedes-consistency-redis-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-cache-stampedes-consistency-redis-0225
  // Fire 100 concurrent requests at the exact instant the key expires
  const results = await Promise.all(Array.from({ length: concurrency }, () => fetchCounts()));
  const elapsedMs = performance.now() - start;

  const coalescedCount = results.filter((r) => r.source === 'coalesced').length;
  const { totalQueries, peakConcurrency } = db.stats();

  console.log(`\n=== ${useSingleflight ? 'WITH Singleflight Coalescing' : 'WITHOUT Coalescing (Stampede!)'} ===`);
  console.log(`Concurrent callers: ${concurrency}`);
  console.log(`PostgreSQL queries executed: ${totalQueries} (Peak DB concurrency: ${peakConcurrency})`);
  console.log(`Callers served via shared Promise: ${coalescedCount}`);
  console.log(`Wall-clock time for all 100 callers: ${elapsedMs.toFixed(1)} ms`);
}

// Demonstrate XFetch probabilistic early expiration trigger rate
function demoXFetch() {
  const deltaMs = 200; // Recompute takes 200ms
  const beta = 1.0;
  const expiryMs = 10_000;
  const trials = 5_000;

```

**Check this part.** Fire 100 concurrent requests at the exact instant the key expires const results = await Promise.all(Array.from({ length: concurrency }, () => fetchCounts())); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · console.log('\n=== XFetch Early-Refresh Probability (delta=200ms, beta=1.0, expiry=10,000ms) ===');.** Add this immediately after the preceding part in `cache-stampedes-consistency-redis-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-cache-stampedes-consistency-redis-0225
  console.log('\n=== XFetch Early-Refresh Probability (delta=200ms, beta=1.0, expiry=10,000ms) ===');
  for (const remainingMs of [5_000, 1_000, 500, 200, 50]) {
    const now = expiryMs - remainingMs;
    let refreshes = 0;
    for (let i = 0; i < trials; i++) {
      const rand = Math.max(Number.MIN_VALUE, Math.random());
      const shouldRefresh = now - deltaMs * beta * Math.log(rand) >= expiryMs;
      if (shouldRefresh) refreshes++;
    }
    console.log(`Time remaining: ${String(remainingMs).padStart(4)}ms -> early refresh trigger rate: ${((refreshes / trials) * 100).toFixed(2)}%`);
  }
}

await runStampedeScenario(false);
await runStampedeScenario(true);
demoXFetch();
```

**Check this part.** console.log('\n=== XFetch Early-Refresh Probability (delta=200ms, beta=1.0, expiry=10,000ms) ==='); for (const remainingMs of [5_000, 1_000, 500, 200, 50]) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-cache-stampedes-consistency-redis-0225" file="cache-stampedes-consistency-redis-lab.mjs" title="Complete cache-stampedes-consistency-redis-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// singleflight-stampede.mjs
// Run: node singleflight-stampede.mjs

class Singleflight {
  constructor() {
    this.inFlight = new Map();
  }

  async do(key, fn) {
    const existing = this.inFlight.get(key);
    if (existing) {
      return { value: await existing, shared: true };
    }

    const promise = (async () => fn())();
    this.inFlight.set(key, promise);

    try {
      const value = await promise;
      return { value, shared: false };
    } finally {
      this.inFlight.delete(key);
    }
  }
}

// Simulated slow PostgreSQL query that gets even slower under concurrency
function createMockDb() {
  let totalQueries = 0;
  let activeQueries = 0;
  let peakConcurrency = 0;

  return {
    async queryCounts(workspaceId) {
      totalQueries++;
      activeQueries++;
      peakConcurrency = Math.max(peakConcurrency, activeQueries);

      // Simulate contention: base 80ms + 2ms per concurrent query
      const latencyMs = 80 + activeQueries * 2;
      await new Promise((resolve) => setTimeout(resolve, latencyMs));

      activeQueries--;
      return { workspaceId, counts: [{ status: 'INDEXED', total: 420 }], latencyMs };
    },
    stats() {
      return { totalQueries, peakConcurrency };
    },
  };
}

async function runStampedeScenario(useSingleflight) {
  const cache = new Map(); // Empty = hot key just expired
  const db = createMockDb();
  const sf = new Singleflight();
  const key = 'flow:v1:counts:ws_enterprise';
  const concurrency = 100;

  const start = performance.now();

  const fetchCounts = async () => {
    const cached = cache.get(key);
    if (cached) return { source: 'cache', data: cached, shared: false };

    if (!useSingleflight) {
      const data = await db.queryCounts('ws_enterprise');
      cache.set(key, data);
      return { source: 'database', data, shared: false };
    }

    const { value, shared } = await sf.do(key, async () => {
      // Double-check cache inside leader in case another leader just finished
      const recheck = cache.get(key);
      if (recheck) return recheck;
      const data = await db.queryCounts('ws_enterprise');
      cache.set(key, data);
      return data;
    });

    return { source: shared ? 'coalesced' : 'database', data: value, shared };
  };

  // Fire 100 concurrent requests at the exact instant the key expires
  const results = await Promise.all(Array.from({ length: concurrency }, () => fetchCounts()));
  const elapsedMs = performance.now() - start;

  const coalescedCount = results.filter((r) => r.source === 'coalesced').length;
  const { totalQueries, peakConcurrency } = db.stats();

  console.log(`\n=== ${useSingleflight ? 'WITH Singleflight Coalescing' : 'WITHOUT Coalescing (Stampede!)'} ===`);
  console.log(`Concurrent callers: ${concurrency}`);
  console.log(`PostgreSQL queries executed: ${totalQueries} (Peak DB concurrency: ${peakConcurrency})`);
  console.log(`Callers served via shared Promise: ${coalescedCount}`);
  console.log(`Wall-clock time for all 100 callers: ${elapsedMs.toFixed(1)} ms`);
}

// Demonstrate XFetch probabilistic early expiration trigger rate
function demoXFetch() {
  const deltaMs = 200; // Recompute takes 200ms
  const beta = 1.0;
  const expiryMs = 10_000;
  const trials = 5_000;

  console.log('\n=== XFetch Early-Refresh Probability (delta=200ms, beta=1.0, expiry=10,000ms) ===');
  for (const remainingMs of [5_000, 1_000, 500, 200, 50]) {
    const now = expiryMs - remainingMs;
    let refreshes = 0;
    for (let i = 0; i < trials; i++) {
      const rand = Math.max(Number.MIN_VALUE, Math.random());
      const shouldRefresh = now - deltaMs * beta * Math.log(rand) >= expiryMs;
      if (shouldRefresh) refreshes++;
    }
    console.log(`Time remaining: ${String(remainingMs).padStart(4)}ms -> early refresh trigger rate: ${((refreshes / trials) * 100).toFixed(2)}%`);
  }
}

await runStampedeScenario(false);
await runStampedeScenario(true);
demoXFetch();
```
::::
### Expected Output

```text
=== WITHOUT Coalescing (Stampede!) ===
Concurrent callers: 100
PostgreSQL queries executed: 100 (Peak DB concurrency: 100)
Callers served via shared Promise: 0
Wall-clock time for all 100 callers: 284.7 ms

=== WITH Singleflight Coalescing ===
Concurrent callers: 100
PostgreSQL queries executed: 1 (Peak DB concurrency: 1)
Callers served via shared Promise: 99
Wall-clock time for all 100 callers: 83.2 ms

=== XFetch Early-Refresh Probability (delta=200ms, beta=1.0, expiry=10,000ms) ===
Time remaining: 5000ms -> early refresh trigger rate: 0.00%
Time remaining: 1000ms -> early refresh trigger rate: 0.72%
Time remaining:  500ms -> early refresh trigger rate: 8.18%
Time remaining:  200ms -> early refresh trigger rate: 36.70%
Time remaining:   50ms -> early refresh trigger rate: 77.96%
```

Notice two huge wins in the output:
1. Singleflight reduced database queries by **100x** (100 -> 1) and cut wall-clock latency by more than **3x** (285 ms -> 83 ms) because PostgreSQL never suffered lock/CPU contention.
2. In XFetch, with 5 seconds left on the TTL, virtually nobody refreshes (`0.00%`). With 500 ms left, ~8% of callers trigger an early refresh—so at 200 req/s, one caller almost certainly refreshes the key cleanly half a second *before* expiration!

---

## Common Mistakes and Production Failure Scenarios

1. **Forgetting `finally` in Singleflight:** If the leader's DB query rejects with a transient error and you forget `this.inFlight.delete(key)` inside a `finally` block, that rejected `Promise` stays stuck in `inFlight` **forever**, permanently breaking that key for the lifetime of the Node.js process!
2. **Omitting `disableOfflineQueue: true`:** During a Redis maintenance restart, every cached API route freezes until load-balancer timeout instead of immediately falling back to PostgreSQL.
3. **Sharing one Redis instance for both BullMQ queues and application cache:** If `maxmemory-policy` is set to `allkeys-lru` for the cache, Redis silently **evicts active BullMQ job payloads** when memory fills up. If set to `noeviction` for BullMQ, cache writes fail. Always run separate Redis instances (or separate logical deployments with dedicated memory limits) for durable queues vs disposable caches.
4. **Using `KEYS` for wildcard invalidation:** Engineers sometimes try to invalidate all keys for a tenant by running `KEYS flow:*:ws_acme` and deleting them. On a Redis instance with 2 million keys, `KEYS` stalls every single client for hundreds of milliseconds. Instead, track a small per-tenant version counter (`flow:ver:ws_acme`) or delete explicit known keys.
5. **Releasing a distributed lock with plain `DEL`:** If Process A holds a 3-second lock, pauses for 4 seconds due to GC, and then executes plain `DEL lock:key`, it deletes **Process B's** newly acquired lock! Always check the lock's random token inside a Lua script before deleting.

---

## Exercises and Knowledge Checks

1. **Error Cleanup Verification:** Modify `singleflight-stampede.mjs` so the first database call rejects with `new Error('DB timeout')` and the second call succeeds. Verify that all 100 callers of wave 1 receive the rejection cleanly *and* that a subsequent wave 2 call executes a fresh DB query instead of receiving a stuck cached rejection.
2. **Double-Check Why It Matters:** In the `Singleflight` leader callback above, why did we re-check `cache.get(key)` before querying the DB? Trace the interleaving between two sequential requests separated by 1 millisecond.
3. **XFetch Parameter Tuning:** In `demoXFetch()`, change `deltaMs` from `200` to `800` (a slower 800 ms query) and re-run. How does the early-refresh probability at `remainingMs = 1000` change, and why is this automatic scaling desirable?
4. **Fail-Open Design Audit:** You inspect a teammate's PR that caches `workspace_memberships` in Redis for 5 minutes and skips PostgreSQL if Redis returns `{ role: 'admin' }`. What happens when an admin's role is revoked during a Redis network glitch? Should RBAC checks fail open or bypass cache?

---

## References and Further Reading

- [Optimal Probabilistic Cache Stampede Prevention (Vattani, Chierichetti, Lowenstein — VLDB 2015)](https://cseweb.ucsd.edu/~avattani/papers/cache_stampede.pdf)
- [Redis Data Types Overview](https://redis.io/docs/latest/develop/data-types/)
- [Redis Persistence — RDB and AOF](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [node-redis Client Configuration (`disableOfflineQueue`, `socket`)](https://github.com/redis/node-redis/blob/master/docs/client-configuration.md)
- [Google SRE Book — Handling Overload](https://sre.google/sre-book/handling-overload/)
