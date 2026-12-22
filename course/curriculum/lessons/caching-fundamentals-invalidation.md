## Prerequisites and Learning Objectives

::::visualization{id="trace-cache-aside" kind="cache" title="Cache-aside hit, miss, and database fallback"}
::::

Before starting this lesson, review [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems), [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees), and [Standalone Lab: Building a BullMQ Document Worker and Comparing Queue Architectures](/lesson/lab-bullmq-worker-comparison).

By the end of this lesson, you will be able to:

- Explain why caches work using **temporal locality** and **spatial locality**, and quantify latency and database-load savings with hit-ratio math.
- Predict how cache hit ratios affect **p50, p95, and p99 tail latencies** rather than relying solely on averages.
- Compare **Cache-Aside**, **Read-Through**, **Write-Through**, and **Write-Behind** topologies and select the right pattern for a given consistency and write profile.
- Choose bounded **TTLs** and memory **eviction policies** (LRU, LFU, `volatile-lru`, `allkeys-lru`) to protect cache memory without masking stale-data bugs.
- Trace concurrent **cache invalidation races** between database writes and cache fills, and design **tenant-scoped cache keys** (`flow:counts:<workspaceId>`) that prevent cross-tenant data leaks.
- Build and benchmark an $O(1)$ LRU cache with TTL expiration from scratch in Node.js 24.

---

## The Motivating Engineering Problem: Repeated Identical Work

In DocuFlow, every time a user opens their workspace dashboard, the frontend displays summary badges: how many documents are `PENDING_UPLOAD`, `QUEUED`, `PROCESSING`, `INDEXED`, and `FAILED`. To compute those numbers, PostgreSQL runs an aggregation query:

```sql
SELECT status, COUNT(*)::int AS total
FROM documents
WHERE workspace_id = $1
GROUP BY status;
```

For a workspace with 20 documents, PostgreSQL answers in under a millisecond. Now imagine a busy enterprise tenant with 500,000 documents and 400 concurrent users whose dashboards poll or reload every few seconds. Even with a composite index on `(workspace_id, status)`, PostgreSQL must scan hundreds of thousands of index entries on *every single request* to re-count rows that have not changed since 200 milliseconds ago.

Database CPUs spike, connection pools saturate, and unrelated write requests (document uploads, ingestion updates) slow to a crawl—all because the system recomputes the exact same answer hundreds of times per second.

**Caching** solves this by storing the result of an expensive computation or slow I/O read in a faster storage tier closer to the caller, trading a small, bounded window of potential staleness (and extra RAM) for orders-of-magnitude lower latency and database load.

---

## Why Caches Work: Locality and the Storage Hierarchy

A cache only helps if future requests look similar to recent requests. Fortunately, real backend workloads are rarely uniform random distributions—they exhibit strong **locality of reference**:

1. **Temporal locality:** If an item was accessed recently, it is very likely to be accessed again soon. A user refreshing their workspace dashboard, 50 teammates viewing the same newly uploaded quarterly report, or repeated session lookups for an active user all demonstrate temporal locality.
2. **Spatial locality:** If an item is accessed, nearby or related items are likely to be accessed soon. Reading page 1 of a document feed often precedes reading page 2; fetching a workspace's counts often accompanies fetching its workspace metadata.

Web and SaaS traffic frequently follows a **Zipfian (power-law) distribution**—roughly speaking, the classic 80/20 rule (or even 95/5): a tiny hot working set of tenants, documents, or queries accounts for the vast majority of read volume. If that hot working set fits inside RAM, you can serve 90%–99% of reads without touching PostgreSQL's disk-backed tables.

Consider the approximate latency hierarchy of a modern backend:

| Storage / Operation | Typical Latency | Relative Cost |
| :--- | :--- | :--- |
| CPU L1 / L2 cache | ~1–4 ns | 1x |
| Process RAM (`Map` in Node.js) | ~100 ns | 100x |
| Dedicated in-memory cache (Redis over LAN/loopback) | ~0.3–1.5 ms | 10,000x |
| Indexed PostgreSQL point lookup (warm `shared_buffers`) | ~1–5 ms | 30,000x |
| PostgreSQL `GROUP BY` / multi-join / cold SSD read | ~15–200 ms | 500,000x+ |
| External HTTP API or PDF text extraction | ~100–2,000 ms | 5,000,000x+ |

Moving a 40 ms PostgreSQL aggregation into a 1 ms Redis lookup cuts read latency by 40x and removes the query from the database entirely.

---

## Hit Ratio Math and Tail-Latency Reality

Let $h$ be the **cache hit ratio** (the fraction of reads satisfied by the cache, between $0$ and $1$). Then $1 - h$ is the **miss ratio**.

### Effective Average Latency

If a cache hit takes $T_{\text{hit}}$ and a cache miss (checking the cache, querying the database, and populating the cache) takes $T_{\text{miss}}$, the average read latency is:

$$T_{\text{avg}} = h \cdot T_{\text{hit}} + (1 - h) \cdot T_{\text{miss}}$$

Suppose $T_{\text{hit}} = 1\text{ ms}$ and $T_{\text{miss}} = 50\text{ ms}$:
- At $h = 0.50$ (50% hit rate): $T_{\text{avg}} = 0.5(1) + 0.5(50) = 25.5\text{ ms}$. Database load drops by only **2x**.
- At $h = 0.90$ (90% hit rate): $T_{\text{avg}} = 0.9(1) + 0.1(50) = 5.9\text{ ms}$. Database load drops by **10x** ($\frac{1}{1 - 0.90}$).
- At $h = 0.99$ (99% hit rate): $T_{\text{avg}} = 0.99(1) + 0.01(50) = 1.49\text{ ms}$. Database load drops by **100x**.

Notice the **non-linear leverage** near 100%: improving hit ratio from 90% to 99% looks like only 9 percentage points, yet it reduces database read load by another **10x** (from 10% of traffic down to 1%). Conversely, a cache hit rate dropping from 99% to 90% suddenly **multiplies database traffic by 10x**—a common trigger for cascading outages.

### Why Averages Lie About Tail Latency (p95 / p99)

Look at the latency distribution of that exact same 90% hit-rate cache ($T_{\text{hit}} = 1\text{ ms}$, $T_{\text{miss}} = 50\text{ ms}$):

- **p50 (median):** 1 ms (because 90% of requests hit)
- **p90:** 1 ms (right on the boundary)
- **p95:** **50 ms** (because 10% of requests miss, every request above the 90th percentile pays full miss latency!)
- **p99:** **50 ms+** (or worse if misses pile up)

This is a fundamental lesson in systems performance: **a 90% hit rate does nothing to improve p95 or p99 latency**. To improve p95, your hit ratio must exceed 95%. To improve p99, your hit ratio must exceed 99%—or you must use proactive background refresh techniques (which we cover in [Cache Stampedes, Stale Data, and Redis Internals and Failure Modes](/lesson/cache-stampedes-consistency-redis)). And if a single frontend page makes 10 parallel API calls, each with a 90% hit rate, the probability that *all 10* hit the cache is only $0.90^{10} \approx 34.9\%$—meaning 65% of page loads still wait on at least one slow database miss.

---

## Core Caching Topologies

Where does the cache sit relative to your application code and your database? Four architectural patterns dominate backend systems.

```mermaid
flowchart LR
    subgraph CacheAside["1. Cache-Aside (Lazy Loading)"]
        A1["App Service"] -->|"1. GET key"| C1["Cache (Redis)"]
        A1 -->|"2. On miss: SELECT"| D1["PostgreSQL"]
        A1 -->|"3. SET key + TTL"| C1
    end

    subgraph WriteThrough["2. Write-Through"]
        A2["App Service"] -->|"1. Write"| C2["Cache Layer"]
        C2 -->|"2. Sync write"| D2["PostgreSQL"]
    end

    subgraph WriteBehind["3. Write-Behind (Write-Back)"]
        A3["App Service"] -->|"1. Fast write + ACK"| C3["Cache Layer"]
        C3 -.->|"2. Async batched flush"| D3["PostgreSQL"]
    end
```

### 1. Cache-Aside (Lazy Loading)

The application orchestrates both the cache and the database explicitly:
- **Read path:** Check the cache first. On a **hit**, return immediately. On a **miss**, query PostgreSQL, write the result into the cache with a TTL, and return the result.
- **Write path:** Write directly to PostgreSQL, then **delete (invalidate)** or update the corresponding cache key.

**Strengths:**
- Only data actually requested enters RAM (no wasted memory on unread rows).
- The cache is strictly decoupled from the database; if Redis goes down, the application can ignore cache errors and fall back directly to PostgreSQL (**fail-open**).
- Works naturally with aggregate/computed values (like DocuFlow's workspace document counts) that do not map 1-to-1 to a single table row.

**Weaknesses:**
- Every cold key incurs an extra round-trip penalty (cache miss + DB read + cache write).
- Cache invalidation logic lives in application code and must be maintained whenever a new write path mutates the underlying data.

Cache-Aside is the default workhorse of web backends—and the exact pattern we implement in [DocuFlow Milestone 7: Redis Caching, Invalidation, and Fail-Open Degradation](/lesson/docuflow-redis-caching).

### 2. Read-Through

In Read-Through, the application treats the cache itself as its primary data store. When a miss occurs, the **cache layer** (a caching proxy or library plugin) fetches the row from the database, stores it, and returns it to the application.

**Trade-off:** Simplifies read code and centralizes miss-handling/coalescing, but requires a cache provider or middleware that understands your database schema and queries. Rarely used for complex SQL aggregations; more common for entity-by-ID lookups or CDN edge caches (where the CDN fetches missing assets from your origin server).

### 3. Write-Through

Every write goes through the cache, which synchronously writes to both the cache and the underlying database before returning success to the caller.

**Trade-off:** Reads rarely encounter stale data or cold misses for recently written items. However, **write latency increases** (two sequential or coordinated network hops), and **cache pollution** occurs because newly written items occupy RAM even if nobody ever reads them.

### 4. Write-Behind (Write-Back)

The application writes to the cache, which acknowledges immediately and flushes batched writes to the database asynchronously later.

**Trade-off:** Delivers extreme write throughput and coalesces many rapid updates to the same key (for example, incrementing a view counter 10,000 times per second and flushing one `UPDATE` every 5 seconds). The price is **durability risk**: if the cache node crashes before flushing, acknowledged writes are permanently lost. Never use Write-Behind for financial ledgers, user uploads, or authoritative document state—reserve it for loss-tolerant telemetry, analytics counters, or OS page caches that explicitly coordinate with WAL `fsync`.

### Strategy Comparison Summary

| Strategy | Read Latency (Warm) | Write Latency | Cache Pollution | Consistency | Risk on Cache Crash |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Cache-Aside** | Fast | Normal (DB + DEL) | Low (lazy) | Eventual (TTL / invalidation) | None (DB is source of truth) |
| **Read-Through** | Fast | Normal | Low (lazy) | Eventual | None (falls back to DB) |
| **Write-Through** | Fast (pre-warmed) | Higher (Cache + DB) | High | High (for cached keys) | Low (DB already updated) |
| **Write-Behind** | Fast | Very Fast | High | Eventual (DB lags cache) | **Data loss** of unflushed writes |

---

## TTL Selection and Memory Eviction Policies

A cache has finite RAM. Without expiration and eviction rules, a growing cache eventually runs out of memory and starts rejecting writes or crashing the process.

### Designing Time-To-Live (TTL)

Every cached key should carry an explicit **TTL** (expiration duration), even when you also perform explicit invalidation on writes. Why?

1. **Safety net against missed invalidations:** A background SQL migration, a worker crash between DB commit and Redis `DEL`, or a new endpoint whose author forgot to call `invalidate()` will eventually heal itself once the TTL expires.
2. **Automatic reclamation of inactive tenants:** Workspaces that go idle naturally free their cache memory.

How long should the TTL be? Match it to the **staleness tolerance of the business requirement**:
- **DocuFlow workspace counts:** `10 seconds` (plus explicit invalidation on document state transitions). Even if an invalidation fails due to a transient Redis blip, counts are never more than 10 seconds behind reality, while a busy dashboard gets >99% hit rates during burst traffic.
- **User profile / workspace name:** `60–300 seconds` with explicit invalidation on profile update.
- **Immutable content-addressed data** (e.g., extracted text keyed by `content_sha256`): Hours or days—because an immutable hash never changes!

**Avoid synchronized TTLs (TTL jitter):** If a batch job warms 10,000 keys at midnight with an identical `EX 3600`, all 10,000 keys expire on the exact same second at 01:00, hammering PostgreSQL simultaneously. Adding small random jitter—for example `baseTtl + Math.floor(Math.random() * jitterSeconds)`—spreads expirations smoothly across time.

### Memory Eviction Policies

When a cache reaches its configured memory ceiling (`maxmemory` in Redis, or `maxEntries` in an in-process cache), it must **evict** an existing entry to make room for a new one:

- **LRU (Least Recently Used):** Evicts the entry that has gone the longest without being read or written. Implemented in $O(1)$ using a hash map paired with a doubly linked list (or JavaScript's insertion-ordered `Map`). Great for temporal locality, but vulnerable to **scan pollution**—one sequential batch job reading 100,000 cold records can flush out the entire hot working set!
- **LFU (Least Frequently Used):** Evicts the entry with the lowest access frequency. Protects hot items against one-off scans, though classic LFU can suffer from "stale popular" keys unless frequency counters decay over time (Redis uses a logarithmic Morris counter with configurable decay `lfu-decay-time`).
- **FIFO (First In, First Out):** Evicts the oldest inserted item regardless of recent hits. Simple, but ignores temporal locality.
- **Random:** Evicts a random key—surprisingly decent under uniform workloads and zero tracking overhead, but worse than LRU/LFU under skewed Zipfian traffic.

In Redis, you configure this via `maxmemory-policy`:
- `allkeys-lru` / `allkeys-lfu`: Evicts any key using approximated LRU/LFU (Redis samples `maxmemory-samples` keys, default 5, to achieve near-exact LRU without storing doubly linked list pointers on every key). Best for dedicated cache instances.
- `volatile-lru` / `volatile-lfu`: Evicts *only* keys that have a TTL set. Useful when a Redis instance holds both volatile cache entries and non-expiring operational data—though separating cache Redis from queue/state Redis is even safer.
- `noeviction`: Returns an error on writes once full. Correct for queues (like BullMQ, where evicting a job means losing work), **wrong** for pure caches.

---

## Why Cache Invalidation Is Subtle Under Concurrency

Phil Karlton's famous remark—"There are only two hard things in Computer Science: cache invalidation and naming things"—is not a joke about forgetting to call `redis.del(key)`. Even if you remember to invalidate on every single write, **concurrent reads and writes can interleave to write stale data into the cache**.

Trace this sequence carefully:

```mermaid
sequenceDiagram
    participant Reader as "Request A (Read)"
    participant Writer as "Request B (Write)"
    participant Cache as "Redis Cache"
    participant DB as "PostgreSQL"

    Reader->>Cache: "1. GET flow:counts:ws_acme -> MISS"
    Reader->>DB: "2. SELECT counts -> returns {INDEXED: 10}"
    Note over Reader: "Request A paused by GC or network latency"
    Writer->>DB: "3. UPDATE document status -> INDEXED (now 11)"
    Writer->>Cache: "4. DEL flow:counts:ws_acme (key doesn't exist yet!)"
    Reader->>Cache: "5. SET flow:counts:ws_acme {INDEXED: 10} EX 300"
    Note over Cache: "POISONED! Stale value 10 cached for 5 minutes"
```

Look closely at what happened:
1. Request A missed the cache and read the old count (`10`) from PostgreSQL.
2. Before Request A wrote `10` into Redis, Request B committed a new `INDEXED` document (count is now `11`) and faithfully deleted `flow:counts:ws_acme` from Redis.
3. Request A resumed and executed `SET flow:counts:ws_acme {INDEXED: 10}`.
4. Because Request B already ran its `DEL`, nothing will invalidate that stale value until the next write—or until the TTL expires!

### Concrete Defenses Against Invalidation Races

1. **Delete instead of update on writes:** Why did Request B run `DEL` rather than `SET`? If two concurrent writers (`B1` setting count to 11, `B2` setting count to 12) both run `SET` after committing, network reordering can leave `11` overwriting `12` in Redis. Deleting the key lets the next read re-fetch the latest committed state.
2. **Invalidate *after* database commit, never before:** Deleting the cache *before* the DB transaction commits opens a much wider race window where concurrent readers immediately re-read the uncommitted old value and refill the cache before the commit finishes.
3. **Keep TTLs short as a bounded staleness ceiling:** In the race above, a 5-minute TTL leaves stale data visible for 5 minutes; a 10-second TTL bounds the worst-case race to 10 seconds.
4. **Versioned keys / monotonic tokens (when strict consistency is needed):** Include a monotonically increasing version or `updated_at` watermark in the key (e.g., `doc:<workspaceId>:<docId>:v<version>`). Stale reads write to `v10`, while callers ask for `v11`—eliminating overwrite races completely at the cost of an extra version lookup or immutable key pattern.
5. **Avoid caching read-after-write critical paths:** Never rely on a cache to decide authorization (`WorkspaceAccessGuard`), quota enforcement (`used_bytes + byte_size <= quota_bytes`), or job leasing. Those invariants belong strictly in PostgreSQL transactions.

---

## Multi-Tenant Cache Key Design and Preventing Cross-Tenant Leaks

In a multi-tenant system like DocuFlow (reviewed in [RBAC, Multi-Tenancy Models, and Tenant Isolation Boundaries](/lesson/rbac-multitenancy-isolation)), **a cache key is a security boundary**.

Imagine an engineer writes:

```ts
// DANGEROUS: Missing workspaceId and unstructured prefix
const key = `counts:${userId}`; // or worse: `counts:all`
```

Or imagine two workspaces named `acme` and `acme:counts` when keys are concatenated carelessly without delimiters or validation. If Workspace A's cached document counts, search results, or document previews are ever returned to Workspace B, you have a **cross-tenant data breach**.

### Rules for Safe Cache Keys

Follow a deterministic, versioned, tenant-scoped key convention:

```text
<app>:<version>:<domain>:<workspaceId>[:<resourceId>]
```

For DocuFlow's workspace document counts:

```text
flow:v1:counts:<workspaceId>
```

(Or `flow:counts:<workspaceId>` when starting clean, bumping to `v2` whenever the JSON payload shape changes so old deployments and new deployments during a rolling upgrade never crash trying to parse each other's cached JSON!)

Key design invariants:
1. **Always authorize *before* reading the cache:** `WorkspaceAccessGuard` must verify the caller's live session and workspace membership *before* the controller ever checks Redis. Never treat a cache hit as a shortcut around authentication or RBAC.
2. **Always include `workspaceId` in every tenant-scoped key:** Even if a document has a globally unique UUID `docId`, keying by `flow:v1:doc:<workspaceId>:<docId>` ensures defense-in-depth—a bug passing a `docId` from another tenant cannot produce a cache hit.
3. **Validate or encode key segments:** Reject whitespace, control characters, or unexpected colons in IDs (UUIDs and validated slugs are naturally safe) so user input cannot forge a collision with another key namespace.
4. **Include schema version (`v1`) when payload shapes evolve:** Changing a cached object from an array to `{ counts, total }` without changing the key prefix causes instant runtime `TypeError`s in production during deployment rollouts.
5. **Beware negative caching (`null` / 404):** Caching "not found" results protects the database from repeated probes for nonexistent IDs (cache penetration), but always use a very short TTL (e.g., 5–15s) and invalidate it when the resource is created.

---

## Executable Local Experiment: Building and Benchmarking an O(1) LRU Cache with TTL

Let's prove locality, eviction, and tail-latency math empirically. In JavaScript, `Map` preserves **insertion order**, which lets us build a true $O(1)$ LRU cache without manually wiring doubly linked list pointers: on every `get()` hit, we delete the key and re-insert it at the tail (most recently used); on capacity overflow, `map.keys().next().value` is always the head (least recently used)!

- **Filename:** `lru-cache-experiment.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node lru-cache-experiment.mjs`

**Build `caching-fundamentals-invalidation-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · lru-cache-experiment.mjs.** Add this immediately after the preceding part in `caching-fundamentals-invalidation-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-caching-fundamentals-invalidation-0276
// lru-cache-experiment.mjs
// Run: node lru-cache-experiment.mjs

class TtlLruCache {
  constructor({ maxEntries, defaultTtlMs }) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.store = new Map(); // insertion order = LRU (head) -> MRU (tail)
    this.stats = { hits: 0, misses: 0, expired: 0, evictions: 0 };
  }

  get(key, now = Date.now()) {
    const entry = this.store.get(key);
    if (!entry) {
      this.stats.misses++;
      return undefined;
    }

    if (now >= entry.expiresAt) {
      this.store.delete(key);
      this.stats.expired++;
      this.stats.misses++;
      return undefined;
    }

```

**Check this part.** Run: node lru-cache-experiment.mjs constructor({ maxEntries, defaultTtlMs }) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-caching-fundamentals-invalidation-0276-practice-1" type="testing-challenge" title="Verify the failure boundary in caching-fundamentals-invalidation-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `caching-fundamentals-invalidation-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · Refresh recency in O(1): move key to tail (most recently used).** Add this immediately after the preceding part in `caching-fundamentals-invalidation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-caching-fundamentals-invalidation-0276
    // Refresh recency in O(1): move key to tail (most recently used)
    this.store.delete(key);
    this.store.set(key, entry);
    this.stats.hits++;
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs, now = Date.now()) {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      this.store.delete(oldestKey);
      this.stats.evictions++;
    }
    this.store.set(key, { value, expiresAt: now + ttlMs });
  }

  delete(key) {
    return this.store.delete(key);
  }
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

```

**Check this part.** Refresh recency in O(1): move key to tail (most recently used) this.store.set(key, entry); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · function runWorkload({ name, keyPicker, totalRequests, cacheCapacity }) {.** Add this immediately after the preceding part in `caching-fundamentals-invalidation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-caching-fundamentals-invalidation-0276
function runWorkload({ name, keyPicker, totalRequests, cacheCapacity }) {
  const cache = new TtlLruCache({ maxEntries: cacheCapacity, defaultTtlMs: 10_000 });
  const latenciesMs = [];
  let dbQueries = 0;

  // Deterministic pseudo-time so the experiment is fast and reproducible
  let simulatedNow = 1_000_000;

  for (let i = 0; i < totalRequests; i++) {
    simulatedNow += 5; // 5 ms between requests (200 req/s)
    const workspaceId = keyPicker(i);
    const cacheKey = `flow:v1:counts:${workspaceId}`;

    const cached = cache.get(cacheKey, simulatedNow);
    if (cached !== undefined) {
      latenciesMs.push(1); // 1 ms cache hit
    } else {
      dbQueries++;
      const computed = { workspaceId, indexed: 42 };
      cache.set(cacheKey, computed, 10_000, simulatedNow);
      latenciesMs.push(50); // 50 ms DB aggregation miss
    }
  }

  latenciesMs.sort((a, b) => a - b);
  const hitRatio = cache.stats.hits / totalRequests;
  const avgMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;

```

**Check this part.** function runWorkload({ name, keyPicker, totalRequests, cacheCapacity }) { const cache = new TtlLruCache({ maxEntries: cacheCapacity, defaultTtlMs: 10_000 }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-caching-fundamentals-invalidation-0276-practice-2" type="testing-challenge" title="Verify the failure boundary in caching-fundamentals-invalidation-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `caching-fundamentals-invalidation-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · console.log(`\n=== ${name} ===`);.** Add this immediately after the preceding part in `caching-fundamentals-invalidation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-caching-fundamentals-invalidation-0276
  console.log(`\n=== ${name} ===`);
  console.log(`Requests: ${totalRequests} | Cache capacity: ${cacheCapacity}`);
  console.log(`Hits: ${cache.stats.hits} | Misses: ${cache.stats.misses} (Expired: ${cache.stats.expired}) | Evictions: ${cache.stats.evictions}`);
  console.log(`Hit Ratio: ${(hitRatio * 100).toFixed(2)}% | DB Load Reduction: ${(totalRequests / dbQueries).toFixed(1)}x`);
  console.log(`Latency -> avg: ${avgMs.toFixed(2)}ms | p50: ${percentile(latenciesMs, 50)}ms | p90: ${percentile(latenciesMs, 90)}ms | p95: ${percentile(latenciesMs, 95)}ms | p99: ${percentile(latenciesMs, 99)}ms`);
}

// Deterministic PRNG (Mulberry32) for reproducible output
function makeRng(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 1. Hot-set workload (92% of traffic hits top 10 workspaces; 8% hits 500 long-tail workspaces)
const rngHot = makeRng(42);
runWorkload({
  name: 'Skewed Workload (92% Hot Tenants, Capacity = 20)',
  totalRequests: 10_000,
  cacheCapacity: 20,
  keyPicker: () => (rngHot() < 0.92 ? `ws_hot_${Math.floor(rngHot() * 10)}` : `ws_cold_${Math.floor(rngHot() * 500)}`),
});

```

**Check this part.** console.log(`\n=== ${name} ===`); console.log(`Requests: ${totalRequests} | Cache capacity: ${cacheCapacity}`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · 2. Very hot workload (99.7% hits top 10 workspaces -> watch p99 drop!).** Add this immediately after the preceding part in `caching-fundamentals-invalidation-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-caching-fundamentals-invalidation-0276
// 2. Very hot workload (99.7% hits top 10 workspaces -> watch p99 drop!)
const rngVeryHot = makeRng(42);
runWorkload({
  name: 'Highly Skewed Workload (99.7% Hot Tenants, Capacity = 20)',
  totalRequests: 10_000,
  cacheCapacity: 20,
  keyPicker: () => (rngVeryHot() < 0.997 ? `ws_hot_${Math.floor(rngVeryHot() * 10)}` : `ws_cold_${Math.floor(rngVeryHot() * 500)}`),
});

// 3. Uniform random workload across 500 tenants with capacity = 20 (cache thrashing)
const rngUniform = makeRng(42);
runWorkload({
  name: 'Uniform Random Workload (500 Tenants, Capacity = 20 — Thrashing)',
  totalRequests: 10_000,
  cacheCapacity: 20,
  keyPicker: () => `ws_${Math.floor(rngUniform() * 500)}`,
});
```

**Check this part.** 2. Very hot workload (99.7% hits top 10 workspaces -> watch p99 drop!) const rngVeryHot = makeRng(42); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-caching-fundamentals-invalidation-0276" file="caching-fundamentals-invalidation-lab.mjs" title="Complete caching-fundamentals-invalidation-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// lru-cache-experiment.mjs
// Run: node lru-cache-experiment.mjs

class TtlLruCache {
  constructor({ maxEntries, defaultTtlMs }) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.store = new Map(); // insertion order = LRU (head) -> MRU (tail)
    this.stats = { hits: 0, misses: 0, expired: 0, evictions: 0 };
  }

  get(key, now = Date.now()) {
    const entry = this.store.get(key);
    if (!entry) {
      this.stats.misses++;
      return undefined;
    }

    if (now >= entry.expiresAt) {
      this.store.delete(key);
      this.stats.expired++;
      this.stats.misses++;
      return undefined;
    }

    // Refresh recency in O(1): move key to tail (most recently used)
    this.store.delete(key);
    this.store.set(key, entry);
    this.stats.hits++;
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs, now = Date.now()) {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      this.store.delete(oldestKey);
      this.stats.evictions++;
    }
    this.store.set(key, { value, expiresAt: now + ttlMs });
  }

  delete(key) {
    return this.store.delete(key);
  }
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function runWorkload({ name, keyPicker, totalRequests, cacheCapacity }) {
  const cache = new TtlLruCache({ maxEntries: cacheCapacity, defaultTtlMs: 10_000 });
  const latenciesMs = [];
  let dbQueries = 0;

  // Deterministic pseudo-time so the experiment is fast and reproducible
  let simulatedNow = 1_000_000;

  for (let i = 0; i < totalRequests; i++) {
    simulatedNow += 5; // 5 ms between requests (200 req/s)
    const workspaceId = keyPicker(i);
    const cacheKey = `flow:v1:counts:${workspaceId}`;

    const cached = cache.get(cacheKey, simulatedNow);
    if (cached !== undefined) {
      latenciesMs.push(1); // 1 ms cache hit
    } else {
      dbQueries++;
      const computed = { workspaceId, indexed: 42 };
      cache.set(cacheKey, computed, 10_000, simulatedNow);
      latenciesMs.push(50); // 50 ms DB aggregation miss
    }
  }

  latenciesMs.sort((a, b) => a - b);
  const hitRatio = cache.stats.hits / totalRequests;
  const avgMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;

  console.log(`\n=== ${name} ===`);
  console.log(`Requests: ${totalRequests} | Cache capacity: ${cacheCapacity}`);
  console.log(`Hits: ${cache.stats.hits} | Misses: ${cache.stats.misses} (Expired: ${cache.stats.expired}) | Evictions: ${cache.stats.evictions}`);
  console.log(`Hit Ratio: ${(hitRatio * 100).toFixed(2)}% | DB Load Reduction: ${(totalRequests / dbQueries).toFixed(1)}x`);
  console.log(`Latency -> avg: ${avgMs.toFixed(2)}ms | p50: ${percentile(latenciesMs, 50)}ms | p90: ${percentile(latenciesMs, 90)}ms | p95: ${percentile(latenciesMs, 95)}ms | p99: ${percentile(latenciesMs, 99)}ms`);
}

// Deterministic PRNG (Mulberry32) for reproducible output
function makeRng(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 1. Hot-set workload (92% of traffic hits top 10 workspaces; 8% hits 500 long-tail workspaces)
const rngHot = makeRng(42);
runWorkload({
  name: 'Skewed Workload (92% Hot Tenants, Capacity = 20)',
  totalRequests: 10_000,
  cacheCapacity: 20,
  keyPicker: () => (rngHot() < 0.92 ? `ws_hot_${Math.floor(rngHot() * 10)}` : `ws_cold_${Math.floor(rngHot() * 500)}`),
});

// 2. Very hot workload (99.7% hits top 10 workspaces -> watch p99 drop!)
const rngVeryHot = makeRng(42);
runWorkload({
  name: 'Highly Skewed Workload (99.7% Hot Tenants, Capacity = 20)',
  totalRequests: 10_000,
  cacheCapacity: 20,
  keyPicker: () => (rngVeryHot() < 0.997 ? `ws_hot_${Math.floor(rngVeryHot() * 10)}` : `ws_cold_${Math.floor(rngVeryHot() * 500)}`),
});

// 3. Uniform random workload across 500 tenants with capacity = 20 (cache thrashing)
const rngUniform = makeRng(42);
runWorkload({
  name: 'Uniform Random Workload (500 Tenants, Capacity = 20 — Thrashing)',
  totalRequests: 10_000,
  cacheCapacity: 20,
  keyPicker: () => `ws_${Math.floor(rngUniform() * 500)}`,
});
```
::::
### Expected Output

```text
=== Skewed Workload (92% Hot Tenants, Capacity = 20) ===
Requests: 10000 | Cache capacity: 20
Hits: 9163 | Misses: 837 (Expired: 40) | Evictions: 777
Hit Ratio: 91.63% | DB Load Reduction: 11.9x
Latency -> avg: 5.10ms | p50: 1ms | p90: 1ms | p95: 50ms | p99: 50ms

=== Highly Skewed Workload (99.7% Hot Tenants, Capacity = 20) ===
Requests: 10000 | Cache capacity: 20
Hits: 9914 | Misses: 86 (Expired: 40) | Evictions: 26
Hit Ratio: 99.14% | DB Load Reduction: 116.3x
Latency -> avg: 1.42ms | p50: 1ms | p90: 1ms | p95: 1ms | p99: 1ms

=== Uniform Random Workload (500 Tenants, Capacity = 20 — Thrashing) ===
Requests: 10000 | Cache capacity: 20
Hits: 392 | Misses: 9608 (Expired: 0) | Evictions: 9588
Hit Ratio: 3.92% | DB Load Reduction: 1.0x
Latency -> avg: 48.08ms | p50: 50ms | p90: 50ms | p95: 50ms | p99: 50ms
```

### What the Output Proves

1. **First run (91.63% hit ratio):** Average latency drops from 50 ms to ~5.1 ms and DB load drops ~12x, yet **p95 and p99 remain stuck at 50 ms** because more than 5% of requests still miss!
2. **Second run (99.14% hit ratio):** Crossing the 99% threshold collapses **p95 and p99 all the way to 1 ms**, cutting DB load by over 116x.
3. **Third run (3.92% hit ratio):** When the active working set (500 keys) dwarfs the cache capacity (20 keys) with no locality, the cache spends all its energy evicting keys right before they are requested again (**cache thrashing**), adding overhead with virtually zero benefit.

---

## Common Mistakes and Production Failure Scenarios

1. **Caching before fixing slow queries:** Putting Redis in front of an unindexed `O(N)` SQL query hides the bug during normal traffic and causes catastrophic collapse the moment the cache restarts cold or experiences an eviction wave. Always index PostgreSQL first, then cache hot reads.
2. **Unbounded in-process `Map` caches (memory leaks):** Storing cached data in a plain `new Map()` inside Node.js without a `maxEntries` limit and TTL causes the V8 heap to grow monotonically until the container crashes with `FATAL ERROR: Reached heap limit Allocation failed` (OOM).
3. **In-process caching in a horizontally scaled fleet without understanding coherence:** If you run 4 Node.js API replicas and each holds its own in-process LRU cache, invalidating `flow:counts:ws_acme` on Replica 1 leaves Replicas 2, 3, and 4 serving stale data until their TTLs expire. Shared distributed caches like Redis give all replicas a single coherent view.
4. **Serializing huge objects ("Big Keys"):** Caching a 5 MB array of 10,000 full document bodies under one Redis key burns network bandwidth, stalls Redis's single-threaded event loop during transfer, and spikes Node.js `JSON.parse()` CPU time. Cache compact projections (like counts or paginated summaries).
5. **Ignoring cold-cache startup:** After a Redis failover or flush, hit ratio drops to 0% instantaneously. If your database connection pool cannot survive 100% miss traffic during warmup, your cache has quietly become a hidden single point of failure.

---

## Exercises and Knowledge Checks

1. **Hit-Ratio Math:** An endpoint currently hits PostgreSQL in 80 ms. You add Redis (2 ms hit latency). What hit ratio is required to cut PostgreSQL read QPS by 20x? At that exact hit ratio, what are the expected p50, p90, p95, and p99 latencies?
2. **Scan Pollution Experiment:** Modify `lru-cache-experiment.mjs` to inject a one-time batch scan of 100 unique `ws_scan_0..99` keys right in the middle of the "Highly Skewed Workload" (at `i === 5000`). Measure how many hot keys get evicted and how many extra misses occur immediately after the scan.
3. **TTL Jitter:** Update `TtlLruCache.set` to accept a `jitterMs` parameter and add random jitter `[0, jitterMs]` to `expiresAt`. Verify that 10 hot keys inserted at `t = 0` no longer all expire on the same millisecond.
4. **Invalidation Ordering:** Explain in your own words why executing `await redis.del(key)` *inside* a PostgreSQL transaction before `COMMIT` can still poison the cache with stale data under `READ COMMITTED` isolation.

---

## References and Further Reading

- [Redis Documentation — Caching Patterns and Eviction](https://redis.io/docs/latest/develop/use/patterns/)
- [Redis Memory Management and `maxmemory-policy`](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/)
- [Facebook Engineering: Scaling Memcache at Facebook (NSDI '13)](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)
- [System Design Primer — Cache](https://github.com/donnemartin/system-design-primer#cache)
