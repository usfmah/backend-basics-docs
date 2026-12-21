## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 40 — Practical](/lesson/40-practical), you locked down **DocuFlow** with Helmet headers, rate limiting, BOLA/BFLA isolation, SSRF guards, and audit logging.

DocuFlow is now feature-rich and secure—but is it *fast*? On a laptop with 5 sample documents, every endpoint feels instant. Put 50,000 documents into PostgreSQL and throw 20 concurrent users at `GET /api/v1/workspaces/:workspaceId/documents`, and hidden traps suddenly surface: N+1 query loops, full-table scans, and exhausted database pools!

In [Lesson 41 — Concepts](/lesson/41-concepts), Sriniously gave us the golden rule of performance engineering: **measure, don't guess**. Before we scale DocuFlow across multiple servers in Lesson 44, let's make a single instance lean and fast:

1. **Seed Realistic Volume & Measure a Baseline:** Insert 50,000 documents into PostgreSQL and record real **P50 / P99 latency** and **Requests/sec (RPS)** with `autocannon`.
2. **Catch & Fix a TypeORM N+1 Query:** Turn on TypeORM SQL logging in development, spot an N+1 loop fetching each document's `IngestionJob`, and replace it with a single `QueryBuilder` `leftJoinAndSelect`.
3. **Add a Composite Index & Prove It with `EXPLAIN (ANALYZE, BUFFERS)`:** Watch PostgreSQL switch from a slow `Seq Scan` to a blazing-fast `Index Scan`!
4. **Tune the Connection Pool, Add PgBouncer & Track Cache Hit Ratio:** Wire explicit TypeORM pool timeouts, add **PgBouncer** to `docker-compose.yml`, and expose Redis hit/miss counters on Lesson 36's `/metrics`.

---

## Plain-English Primer: 4 Performance Tools Explained Simply

If you've never profiled a database or Node.js app before, here's what each tool does in plain English:

1. **P50 vs. P99 Latency (`autocannon`):** Averages lie! If 99 requests take `10ms` and 1 takes `2,000ms`, the average looks fine—but 1 in 100 users is staring at a frozen screen. **P50** (median) is the typical user's wait; **P99** is the slowest 1% of users. `autocannon` sends real load and prints both.
2. **The N+1 Query Trap:** Imagine asking PostgreSQL for 50 documents (**1 query**), and then running a `for` loop that asks PostgreSQL *"give me the job for doc #1... now doc #2... now doc #50"* (**50 more queries**). That's `1 + 50 = 51` round-trips for one page! Turning on TypeORM's `logging: ['query']` in dev makes N+1 bugs jump right off your terminal screen.
3. **`EXPLAIN (ANALYZE, BUFFERS)`:** PostgreSQL's built-in X-ray machine. Plain `EXPLAIN` only *guesses* how a query will run; `EXPLAIN (ANALYZE, BUFFERS)` actually executes it and shows whether Postgres read the whole table page by page (`Seq Scan`) or jumped straight to the matching rows (`Index Scan`), plus how many 8KB data pages (`Buffers`) it touched.
4. **Connection Pool & PgBouncer:** Opening a brand-new PostgreSQL TCP connection takes time and memory, so TypeORM keeps a small reusable **pool** (`max: cfg.database.poolMax`). **PgBouncer** sits in front of PostgreSQL in `transaction` mode—multiplexing hundreds of app connections onto a small number of real Postgres connections so scaling out in Lesson 44 doesn't overwhelm your database.

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [PostgreSQL: Using `EXPLAIN`](https://www.postgresql.org/docs/current/using-explain.html), [TypeORM Select Query Builder](https://typeorm.io/select-query-builder), [PgBouncer Pooling Modes](https://www.pgbouncer.org/features.html), and [Node.js Profiling (`--cpu-prof`)](https://nodejs.org/en/learn/getting-started/profiling).

---

## Requirements & Expected Behavior

By the end of this lesson, your performance work in `docuflow/` will satisfy five measurable goals:

1. **Realistic Seed & Baseline:** A seed script inserts at least 50,000 `documents` rows (with related `ingestion_jobs`) across multiple workspaces, and you record **Before** and **After** `autocannon` numbers (`P50`, `P99`, `RPS`) in `docs/perf-baseline.md`.
2. **Zero N+1 Queries:** With TypeORM `logging: ['query', 'error', 'warn']` in development, `GET /api/v1/workspaces/:workspaceId/documents?limit=50` executes **at most 2 SQL queries** (data + count)—never 51!
3. **Verified Composite Index:** A TypeORM migration creates `idx_documents_ws_status_created` on `(workspace_id, status, created_at DESC)`, and `EXPLAIN (ANALYZE, BUFFERS)` confirms `Index Scan` with far fewer buffer reads.
4. **Tuned Pool & PgBouncer Ready:** TypeORM configures `extra: { max: cfg.database.poolMax, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, statement_timeout: cfg.database.queryTimeoutMs }`, and `docker-compose.yml` runs a working PgBouncer service (`POOL_MODE=transaction`, `DEFAULT_POOL_SIZE=25`, `MAX_CLIENT_CONN=500`).
5. **Cache Hit Ratio on `/metrics`:** `MetricsService` (Lesson 36) tracks `docuflow_cache_requests_total{cache, result="hit|miss"}` inside your Redis cache-aside service (Lesson 26).

---

## Step-by-Step Implementation Guidance

### Step 1 — Install `autocannon`, Seed 50,000 Rows & Record Your Baseline

Install `autocannon` as a dev dependency:

```bash
npm install -D autocannon
```

Write a small script `scripts/seed-perf.ts` that batch-inserts 50,000 documents (plus `ingestion_jobs`) across 10 workspaces (`ws-perf-1` ... `ws-perf-10`) using parameterized inserts. Then capture your **Before** baseline:

```bash
npx autocannon -c 20 -d 15 \
  -H "Authorization: Bearer <your-dev-token>" \
  "http://localhost:3000/api/v1/workspaces/ws-perf-1/documents?status=INDEXED&limit=50"
```

Write down the **Before** `P50`, `P97.5`/`P99`, and `Req/Sec` in `docs/perf-baseline.md`.

### Step 2 — Worked Example: Eliminate the N+1 Query in `DocumentsRepository`

Turn on SQL query logging in `TypeOrmModule.forRootAsync`:
```typescript
logging: cfg.nodeEnv === 'development' ? ['query', 'error', 'warn'] : ['error'],
```

Now compare the slow N+1 loop against the single-query `QueryBuilder` fix:

```typescript
// ANTI-PATTERN (N+1): 1 query for 50 docs + 50 separate queries for jobs = 51 SQL round-trips!
// const docs = await this.docRepo.find({ where: { workspaceId }, take: 50 });
// for (const doc of docs) {
//   doc.latestJob = await this.jobRepo.findOne({ where: { documentId: doc.id } });
// }

// OPTIMIZED: 1 joined query + 1 count query (2 queries total, no matter how big `limit` is!)
async listWorkspaceDocuments(
  workspaceId: string,
  status?: DocumentStatus,
  limit = 50,
  offset = 0,
) {
  const qb = this.docRepo
    .createQueryBuilder('doc')
    .leftJoinAndSelect('doc.ingestionJobs', 'job')
    .where('doc.workspaceId = :workspaceId', { workspaceId })
    .orderBy('doc.createdAt', 'DESC')
    .take(limit)
    .skip(offset);

  if (status) {
    qb.andWhere('doc.status = :status', { status });
  }

  return qb.getManyAndCount();
}
```

**Line-by-Line Walkthrough:**
- **`.leftJoinAndSelect('doc.ingestionJobs', 'job')`:** Tells PostgreSQL to fetch each document and its jobs together in **one** SQL join instead of 50 separate queries.
- **`.where('doc.workspaceId = :workspaceId', ...)` + `.andWhere('doc.status = :status', ...)` + `.orderBy('doc.createdAt', 'DESC')`:** Notice the exact column order—`workspace_id`, `status`, `created_at DESC`—which will match our composite B-tree index in Step 3!
- **`.getManyAndCount()`:** Runs the paginated query and a count query (at most 2 SQL statements total) while keeping every parameter safely bound against SQL injection.

### Step 3 — Now Your Turn: Add the Composite Index, Tune the Pool & Wire PgBouncer

1. **Create a TypeORM Migration for the Composite Index:**
   - Add a migration with `public transaction = false;` (required by Postgres for `CONCURRENTLY`, which builds the index without locking writes in production):
     ```sql
     CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_ws_status_created
       ON documents (workspace_id, status, created_at DESC);
     ```
   - Run `EXPLAIN (ANALYZE, BUFFERS)` in `psql` before and after running the migration:
     ```sql
     EXPLAIN (ANALYZE, BUFFERS)
     SELECT id, workspace_id, title, status, created_at
     FROM documents
     WHERE workspace_id = 'ws-perf-1' AND status = 'INDEXED'
     ORDER BY created_at DESC
     LIMIT 50;
     ```
   - Watch the plan transform from `Seq Scan` + `Sort` into **`Index Scan using idx_documents_ws_status_created`**!
2. **Tune TypeORM's Connection Pool (`TypeOrmModule.forRootAsync`):**
   - Pass explicit fail-fast pool limits so a slow database never hangs requests indefinitely:
     ```typescript
     extra: {
       max: cfg.database.poolMax,
       idleTimeoutMillis: 30_000,
       connectionTimeoutMillis: 5_000,
       statement_timeout: cfg.database.queryTimeoutMs,
     }
     ```
3. **Add PgBouncer to `docker-compose.yml`:**
   - Add an `edoburu/pgbouncer` service listening on port `6432` pointing at your Postgres container with `POOL_MODE=transaction`, `MAX_CLIENT_CONN=500`, and `DEFAULT_POOL_SIZE=25`.
4. **Expose Cache Hit/Miss Ratio on `/metrics`:**
   - In Lesson 36's `MetricsService`, add a `Counter` named `docuflow_cache_requests_total` with `labelNames: ['cache', 'result']`.
   - Increment `{ cache: 'workspace_quota', result: 'hit' }` or `result: 'miss'` in your Redis cache-aside service!

---

## Exercises & Independent Challenges

### Exercise 1 — Covering Index (`INCLUDE`) Experiment
Try a **covering index** in `psql` (or a second migration):
```sql
CREATE INDEX idx_documents_ws_status_created_covering
  ON documents (workspace_id, status, created_at DESC)
  INCLUDE (title, mime_type);
```
Run `VACUUM ANALYZE documents;`, then re-run `EXPLAIN (ANALYZE, BUFFERS)` selecting only `(id, title, mime_type, status, created_at)`.
- Does PostgreSQL upgrade from `Index Scan` to **`Index Only Scan`** (`Heap Fetches: 0`)?
- Check index disk size with `\di+ documents` and note the speed-vs-disk trade-off in `docs/perf-baseline.md`.

### Exercise 2 — Capture a Real Node.js CPU Profile
Start your built DocuFlow server with Node's built-in profiler:
```bash
node --cpu-prof dist/main.js
```
Run `autocannon` for 10 seconds, stop DocuFlow cleanly with `Ctrl+C`, and drag the generated `.cpuprofile` file into Chrome DevTools (*Performance* tab) or `speedscope.app`. Spot the top 2 functions spending CPU time (notice how much time goes into JSON serialization vs. waiting on I/O!).

---

## Testing & Verification Instructions

```bash
# 1. Confirm <= 2 SQL queries (zero N+1) in dev logs for a 50-item listing
NODE_ENV=development npm run start:dev
curl -s -H "Authorization: Bearer <token>" \
  "http://localhost:3000/api/v1/workspaces/ws-perf-1/documents?status=INDEXED&limit=50" > /dev/null
# Count the SELECT statements printed in your terminal -> MUST be <= 2!

# 2. Re-run autocannon AFTER your N+1 fix + composite index and compare with docs/perf-baseline.md
npx autocannon -c 20 -d 15 \
  -H "Authorization: Bearer <token>" \
  "http://localhost:3000/api/v1/workspaces/ws-perf-1/documents?status=INDEXED&limit=50"

# 3. Verify DocuFlow runs cleanly through PgBouncer on port 6432
DATABASE_URL="postgres://docuflow:docuflow@localhost:6432/docuflow" npm run start:dev

# 4. Verify cache hit/miss counters appear on /metrics
curl -s http://localhost:3000/metrics | grep docuflow_cache_requests_total
```

---

## Acceptance Criteria

- [ ] 50,000+ rows are seeded into local PostgreSQL and Before/After `autocannon` `P50`, `P99`, and `RPS` numbers are recorded in `docs/perf-baseline.md`.
- [ ] TypeORM SQL logging in `development` confirms `GET /workspaces/:id/documents?limit=50` executes at most 2 queries (zero N+1 loops).
- [ ] A TypeORM migration creates `idx_documents_ws_status_created` on `(workspace_id, status, created_at DESC)` and `EXPLAIN (ANALYZE, BUFFERS)` confirms `Index Scan` (or `Index Only Scan`).
- [ ] TypeORM pool settings (`max`, `idleTimeoutMillis`, `connectionTimeoutMillis`, `statement_timeout`) are wired from `AppConfigService`, and PgBouncer runs in `transaction` mode in `docker-compose.yml`.
- [ ] `docuflow_cache_requests_total{cache, result}` is exposed on `GET /metrics`.
- [ ] Both exercises (covering index `EXPLAIN` check and `--cpu-prof` inspection) are completed.
- [ ] I skimmed [PostgreSQL `EXPLAIN`](https://www.postgresql.org/docs/current/using-explain.html) and [TypeORM Query Builder](https://typeorm.io/select-query-builder) and committed my work.
