## Prerequisites and Learning Objectives

Before starting this lesson, complete [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees).

By the end of this lesson, you will be able to:

- Trace the four stages of the PostgreSQL query execution pipeline: **Parser -> Rewriter -> Planner/Optimizer -> Executor**.
- Explain how **table statistics** (`pg_statistic` / `ANALYZE`) and **selectivity estimates** drive PostgreSQL's cost-based planner choices.
- Read every metric in `EXPLAIN (ANALYZE, BUFFERS)` output: estimated vs actual rows, startup vs total cost, `loops`, and `shared hit` vs `shared read` buffers.
- Distinguish **Seq Scan**, **Index Scan**, **Bitmap Heap Scan**, and **Index-Only Scan**—and understand why PostgreSQL sometimes *correctly* rejects an index.
- Compare the three physical join algorithms (**Nested Loop**, **Hash Join**, and **Merge Join**) and diagnose bad query plans from real SQL output.

---

## The Motivating Engineering Problem: Why Creating an Index Is Not Enough

The `database` trace includes both a simplified B-tree lookup and a sequential/heap-result path alongside transaction scenarios. Select **B-tree index lookup** to watch root-to-leaf traversal and the optional heap visibility check described in this lesson.

::::visualization{id="trace-query-btree-lookup" kind="database" title="Index lookup still has planner and visibility costs"}
::::

A backend engineer notices that listing documents in a workspace takes 450 ms. They add an index, deploy to production, and the endpoint is *still* 450 ms—or even worse, a different query slowed down from 5 ms to 1.2 seconds after a bulk import.

Guessing about database performance is a losing game because **SQL is declarative**: you never explicitly instruct PostgreSQL to use an index. Instead, PostgreSQL's cost-based query planner weighs competing execution strategies and picks whichever plan has the lowest estimated cost. If your query shape prevents index usage, if your table statistics are stale, or if the planner expects a predicate to match 40% of the table, it will quietly ignore your index and fall back to a sequential scan.

The only reliable way to know what PostgreSQL is actually doing is to read its execution plan with **`EXPLAIN (ANALYZE, BUFFERS)`**.

---

## The PostgreSQL Query Execution Pipeline

Every SQL string sent over TCP traverses four internal stages before rows stream back to your Node.js client:

```mermaid
flowchart LR
    SQL["SQL Query + Params"] --> Parser["1. Parser (Lex + Parse AST + Bind Types)"]
    Parser --> Rewriter["2. Rewriter (Expand Views and Rules)"]
    Rewriter --> Planner["3. Planner / Optimizer (Generate + Cost Candidate Plans)"]
    Stats["pg_statistic (ANALYZE Histograms + MCVs)"] --> Planner
    Planner --> Executor["4. Executor (Volcano Pull-Based Plan Tree)"]
    Executor --> Rows["Result Tuples to Client"]
```

1. **Parser & Analyzer:** Checks syntax, resolves table and column names against system catalogs (`pg_class`, `pg_attribute`), verifies types, and produces a typed query tree.
2. **Rewriter:** Expands SQL views into their underlying query definitions.
3. **Planner (Cost-Based Optimizer):** Enumerates candidate access methods (Seq Scan vs Index Scan vs Bitmap Scan), join orders, and join algorithms. Using statistics collected by `ANALYZE` (maintained automatically by `autovacuum`), it estimates how many rows each node will emit (**cardinality estimation**) and computes an abstract cost in units of sequential page reads (`seq_page_cost = 1.0`, `random_page_cost = 4.0` by default, `cpu_tuple_cost = 0.01`).
4. **Executor:** Runs the winning plan tree using a **Volcano (iterator) pull model**: the root node calls `next()` on its child, which calls `next()` on its child, streaming tuples upward without materializing unnecessary intermediate sets unless a blocking node (like `Sort` or `Hash`) requires all input rows first.

### Why Statistics Matter (`ANALYZE`)

PostgreSQL maintains per-column histograms, null fractions, distinct-value counts (`n_distinct`), and **Most Common Values (MCVs)** in `pg_statistic` (viewable via `pg_stats`).

- If `workspace_id = 'ws_acme'` appears in 0.2% of rows (**high selectivity**, low fraction), the planner estimates ~1,000 matching rows out of 500,000 and chooses an **Index Scan**.
- If `status = 'INDEXED'` appears in 95% of rows (**low selectivity**, high fraction), reading 475,000 scattered rows via an index means visiting almost every heap page repeatedly via random I/O—far slower than reading the table sequentially once! The planner *correctly* chooses a **Seq Scan**.
- **Stale statistics hazard:** If you bulk-insert 200,000 rows into a freshly created table and immediately query before `ANALYZE` runs, PostgreSQL may still believe the table has 0 rows and pick a disastrous Nested Loop join. Always run `ANALYZE table_name;` after major bulk loads.

---

## The Four Scan Methods

Understanding the four primary table access nodes makes almost any `EXPLAIN` plan immediately legible:

| Scan Node | How It Works | Best Case | Watch Out For |
| :--- | :--- | :--- | :--- |
| **Seq Scan** | Reads every heap page in physical order from block 0 to end. | Small tables (< a few hundred rows) or queries returning >10–20% of the table. | Large table + tiny result set (missing index, function wrapping column, or type mismatch). |
| **Index Scan** | Walks B-tree to find matching CTIDs, then fetches each corresponding heap page in index order. | Highly selective lookups (`id = $1`) or `ORDER BY ... LIMIT 20` matching index order. | Fetching tens of thousands of scattered rows (random heap I/O). |
| **Bitmap Index Scan + Bitmap Heap Scan** | Scans the B-tree first, builds an in-memory bitmap of matching heap page numbers, sorts by physical page number, then reads each heap page **once** in sequential order. | Medium selectivity (e.g., 1%–15% of table) or combining two indexes with `AND`/`OR`. | `Lossy` heap blocks if `work_mem` is too small (forces rechecking every row on the page). |
| **Index-Only Scan** | Reads all requested columns directly from the B-tree leaf page; checks the **visibility map** to confirm all tuples on the heap page are visible to everyone, skipping the heap fetch completely. | Covering indexes (`INCLUDE`) or selecting only indexed columns on well-vacuumed tables. | High `Heap Fetches:` count means `autovacuum` has not updated the visibility map recently. |

---

## Join Algorithms: Nested Loop, Hash Join, and Merge Join

When joining two tables (for example, `documents` joined to `workspaces` or `memberships`), PostgreSQL chooses among three physical algorithms:

1. **Nested Loop Join ($O(N \times M)$ or $O(N \log M)$ with inner index):**
   - For every row produced by the outer table, probe the inner table.
   - **Fast** when the outer side produces a tiny number of rows (e.g., 1 workspace or 20 paginated documents) and the inner join key is indexed.
   - **Catastrophic** when the planner misestimates 10 outer rows and actually gets 100,000 rows!
2. **Hash Join ($O(N + M)$):**
   - Scans the smaller table once to build an in-memory hash table keyed by the join column (up to `work_mem`), then streams the larger table probing the hash table in O(1) per row.
   - **Fast** for equality joins (`=`) across medium-to-large unsorted datasets.
   - If the hash table exceeds `work_mem`, PostgreSQL spills batches to temporary disk files (`Batches: 4` in `EXPLAIN`).
3. **Merge Join ($O(N + M)$ when pre-sorted):**
   - Walks two inputs that are already sorted by the join key (either via B-tree Index Scans or explicit `Sort` nodes) in a single zipper-like pass.
   - **Fast** for very large joins when both sides have matching B-tree indexes, or when memory is tight.

---

## How to Read `EXPLAIN (ANALYZE, BUFFERS)` Line by Line

Always distinguish two commands:
- **`EXPLAIN <query>`**: Shows only the **estimated** plan without executing the query. Safe on any query, even writes.
- **`EXPLAIN (ANALYZE, BUFFERS) <query>`**: **Actually executes the query** (wrap writes in `BEGIN; EXPLAIN (ANALYZE, BUFFERS) DELETE ...; ROLLBACK;` so you do not destroy data!), and prints **real timings, real row counts, and exact 8 KB page buffer counts**.

Let's dissect a real DocuFlow feed query plan on a 100,000-row `documents` table.

### Plan A: Missing Composite Index (Bad)

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, updated_at
FROM documents
WHERE workspace_id = 'ws_0042'
ORDER BY updated_at DESC, id ASC
LIMIT 20 OFFSET 0;
```

```text
Limit  (cost=2841.12..2841.17 rows=20 width=64) (actual time=24.812..24.816 rows=20 loops=1)
  Buffers: shared hit=1240
  ->  Sort  (cost=2841.12..2843.62 rows=1000 width=64) (actual time=24.810..24.812 rows=20 loops=1)
        Sort Key: updated_at DESC, id
        Sort Method: top-N heapsort  Memory: 28kB
        Buffers: shared hit=1240
        ->  Seq Scan on documents  (cost=0.00..2814.50 rows=1000 width=64) (actual time=0.041..24.190 rows=1000 loops=1)
              Filter: (workspace_id = 'ws_0042'::text)
              Rows Removed by Filter: 99000
              Buffers: shared hit=1240
Planning Time: 0.128 ms
Execution Time: 24.861 ms
```

Read this **from the innermost indented node outward**:
1. **`Seq Scan on documents`**: Read **1,240** 8 KB pages (`shared hit=1240`, meaning ~10 MB of pages scanned from `shared_buffers`), inspected 100,000 rows, and threw away **99,000** (`Rows Removed by Filter: 99000`).
2. **`Sort` (`top-N heapsort`)**: Sorted the surviving 1,000 rows in memory just to keep the top 20.
3. **`Limit`**: Returned 20 rows in **24.861 ms**.

### Plan B: With DocuFlow's Composite Feed Index (Good)

Now add our composite index:

```sql
CREATE INDEX idx_documents_workspace_feed
  ON documents (workspace_id, updated_at DESC, id);
ANALYZE documents;
```

Re-running the exact same `EXPLAIN (ANALYZE, BUFFERS)` yields:

```text
Limit  (cost=0.42..29.18 rows=20 width=64) (actual time=0.032..0.068 rows=20 loops=1)
  Buffers: shared hit=23
  ->  Index Scan using idx_documents_workspace_feed on documents  (cost=0.42..1438.42 rows=1000 width=64) (actual time=0.030..0.064 rows=20 loops=1)
        Index Cond: (workspace_id = 'ws_0042'::text)
        Buffers: shared hit=23
Planning Time: 0.145 ms
Execution Time: 0.088 ms
```

Look at what changed:
- **Zero `Sort` node!** Because the index is already sorted by `(workspace_id, updated_at DESC, id)`, `Limit` pulls just 20 rows from the `Index Scan` and **stops immediately** (notice `actual rows=20` even though `workspace_id = 'ws_0042'` has 1,000 total rows!).
- **Buffers dropped from `1,240` pages to `23` pages** (3 B-tree pages + 20 heap pages)—a **54x I/O reduction**.
- **Execution time dropped from `24.861 ms` to `0.088 ms`**—a **282x speedup**!

### What Every Number Means

- **`cost=0.42..29.18`**: `startup_cost..total_cost`. Startup cost is work before the *first* row can be emitted (near zero for scans; high for `Sort` or `Hash` because they must consume all child rows first).
- **`actual time=0.032..0.068`**: Real milliseconds to first row .. last row **per loop**. If `loops=500`, multiply actual time by `500`!
- **`rows=1000` (estimated) vs `actual rows=20`**: Compare estimated vs actual rows (accounting for `Limit` early stop). If a non-limited node estimates `rows=10` while `actual rows=100000` (off by orders of magnitude), you have stale statistics or correlated columns causing bad join plans.
- **`Buffers: shared hit=X read=Y`**: `shared hit` = 8 KB pages found in PostgreSQL's `shared_buffers` RAM; `shared read` = 8 KB pages fetched from OS cache or physical disk. **Buffers are the single best metric for query efficiency** because timing varies with CPU load and warm caches, whereas buffer count measures exact data volume processed.

---

## Runnable SQL Plan Comparison Experiment

Once you have PostgreSQL running (either locally via `psql` or after Lesson 34 starts DocuFlow's PostgreSQL 17 Docker container), you can execute this complete self-contained SQL script to observe all four scan types and index selectivity firsthand.

- **Filename:** `explain-experiments.sql`
- **Dependencies:** PostgreSQL 17 (`psql` or `docker compose exec -T db psql -U postgres -d docuflow`)
- **Command:** `psql "$DATABASE_URL" -f explain-experiments.sql`

**Assembly guide for `explain-experiments.sql`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Build a temporary relation and collect statistics on a deliberately skewed population.**

```sql part=build-query-execution-explain-plans-explain-experiments-sql
-- Self-contained EXPLAIN (ANALYZE, BUFFERS) lab (uses TEMP table, cleans up on disconnect)
CREATE TEMP TABLE bench_docs (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL,
  title        text NOT NULL,
  status       text NOT NULL,
  updated_at   timestamptz NOT NULL
);

-- Seed 100,000 realistic rows across 100 workspaces
-- 96% INDEXED, 3% QUEUED, 1% FAILED
INSERT INTO bench_docs (id, workspace_id, title, status, updated_at)
SELECT
  'doc_' || lpad(g::text, 6, '0'),
  'ws_' || lpad((g % 100)::text, 4, '0'),
  'Document Title ' || g,
  CASE
    WHEN g % 100 = 0 THEN 'FAILED'
    WHEN g % 33 = 0  THEN 'QUEUED'
    ELSE 'INDEXED'
  END,
  now() - (g || ' seconds')::interval
FROM generate_series(1, 100000) AS g;

ANALYZE bench_docs;
```

Use psql for the backslash commands. Keep one session so its temporary relation survives. Compare the estimated status distribution with a GROUP BY count. This fixture also correlates tenant and status.

**2 · Capture the unindexed tenant feed before tuning.**

```sql part=build-query-execution-explain-plans-explain-experiments-sql
\echo '=== 1. Baseline: Seq Scan + Sort (No feed index yet) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, updated_at
FROM bench_docs
WHERE workspace_id = 'ws_0042'
ORDER BY updated_at DESC, id ASC
LIMIT 20;
```

Find the filter, sort and limit. A limit bounds returned rows but may still require scanning the entire table. Record actual rows removed before adding an index.

::::exercise{id="build-query-execution-explain-plans-explain-experiments-sql-3" type="your-turn" title="Remove a feed sort"}

Continue `explain-experiments.sql` at the current insertion point. Create idx_bench_feed on bench_docs for equality by workspace_id then descending updated_at and ascending id. Refresh statistics and repeat the identical EXPLAIN query.

:::hint
Equality on the leading key leaves entries ordered by the remaining keys.
:::

:::hint
Use ANALYZE after CREATE INDEX. Keep the projection, tenant and LIMIT unchanged.
:::

:::solution
```sql part=build-query-execution-explain-plans-explain-experiments-sql
-- Add composite feed index
CREATE INDEX idx_bench_feed ON bench_docs (workspace_id, updated_at DESC, id);
ANALYZE bench_docs;

\echo '=== 2. With Composite Index: Fast Index Scan, Zero Sort ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, updated_at
FROM bench_docs
WHERE workspace_id = 'ws_0042'
ORDER BY updated_at DESC, id ASC
LIMIT 20;
```

Look for an ordered index scan directly under Limit. The planner can still choose another plan. Compare buffers and actual rows before attributing a speed difference to the missing sort.
:::
::::

**4 · Compare common and rare status filters with one status index.**

```sql part=build-query-execution-explain-plans-explain-experiments-sql
\echo '=== 3. Planner Correctly Chooses Seq Scan for Low-Selectivity Predicate (96% match) ==='
CREATE INDEX idx_bench_status ON bench_docs (status);
ANALYZE bench_docs;

EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM bench_docs WHERE status = 'INDEXED';

\echo '=== 4. Same Index Used (Bitmap / Index Only) for High-Selectivity Predicate (1% match) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title FROM bench_docs WHERE status = 'FAILED';
```

Inspect estimated versus actual rows. The two statements also differ in projection. Repeat using the same SELECT list to isolate selectivity from heap access requirements.

::::exercise{id="build-query-execution-explain-plans-explain-experiments-sql-5" type="design-challenge" title="Cover the projected fields"}

Continue `explain-experiments.sql` at the current insertion point. Add idx_bench_feed_covering with the same ordered keys and include title and status as payload. Vacuum and analyze, then repeat the feed query outside an explicit transaction.

:::hint
Use INCLUDE after the key list so the payload cannot change sort order.
:::

:::hint
Run VACUUM ANALYZE bench_docs before EXPLAIN (ANALYZE, BUFFERS).
:::

:::solution
```sql part=build-query-execution-explain-plans-explain-experiments-sql
\echo '=== 5. Covering Index Enables Index-Only Scan ==='
CREATE INDEX idx_bench_feed_covering
  ON bench_docs (workspace_id, updated_at DESC, id)
  INCLUDE (title, status);
VACUUM ANALYZE bench_docs;

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, updated_at
FROM bench_docs
WHERE workspace_id = 'ws_0042'
ORDER BY updated_at DESC, id ASC
LIMIT 20;
```

Inspect Heap Fetches if the planner picks Index Only Scan. Updates can clear visibility information and force heap checks. Extra payload also increases write and storage cost. Compare with the narrower index before deciding.
:::
::::

::::complete-implementation{id="build-query-execution-explain-plans-explain-experiments-sql" file="explain-experiments.sql" title="explain-experiments.sql" assembled="true"}
```sql
-- Self-contained EXPLAIN (ANALYZE, BUFFERS) lab (uses TEMP table, cleans up on disconnect)
CREATE TEMP TABLE bench_docs (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL,
  title        text NOT NULL,
  status       text NOT NULL,
  updated_at   timestamptz NOT NULL
);

-- Seed 100,000 realistic rows across 100 workspaces
-- 96% INDEXED, 3% QUEUED, 1% FAILED
INSERT INTO bench_docs (id, workspace_id, title, status, updated_at)
SELECT
  'doc_' || lpad(g::text, 6, '0'),
  'ws_' || lpad((g % 100)::text, 4, '0'),
  'Document Title ' || g,
  CASE
    WHEN g % 100 = 0 THEN 'FAILED'
    WHEN g % 33 = 0  THEN 'QUEUED'
    ELSE 'INDEXED'
  END,
  now() - (g || ' seconds')::interval
FROM generate_series(1, 100000) AS g;

ANALYZE bench_docs;
\echo '=== 1. Baseline: Seq Scan + Sort (No feed index yet) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, updated_at
FROM bench_docs
WHERE workspace_id = 'ws_0042'
ORDER BY updated_at DESC, id ASC
LIMIT 20;
-- Add composite feed index
CREATE INDEX idx_bench_feed ON bench_docs (workspace_id, updated_at DESC, id);
ANALYZE bench_docs;

\echo '=== 2. With Composite Index: Fast Index Scan, Zero Sort ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, updated_at
FROM bench_docs
WHERE workspace_id = 'ws_0042'
ORDER BY updated_at DESC, id ASC
LIMIT 20;
\echo '=== 3. Planner Correctly Chooses Seq Scan for Low-Selectivity Predicate (96% match) ==='
CREATE INDEX idx_bench_status ON bench_docs (status);
ANALYZE bench_docs;

EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM bench_docs WHERE status = 'INDEXED';

\echo '=== 4. Same Index Used (Bitmap / Index Only) for High-Selectivity Predicate (1% match) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title FROM bench_docs WHERE status = 'FAILED';
\echo '=== 5. Covering Index Enables Index-Only Scan ==='
CREATE INDEX idx_bench_feed_covering
  ON bench_docs (workspace_id, updated_at DESC, id)
  INCLUDE (title, status);
VACUUM ANALYZE bench_docs;

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, updated_at
FROM bench_docs
WHERE workspace_id = 'ws_0042'
ORDER BY updated_at DESC, id ASC
LIMIT 20;
```
::::

### Expected Highlights in Output

1. **Experiment 1:** `Seq Scan on bench_docs` + `Sort (top-N heapsort)`, ~1,100+ shared buffers touched, ~20–40 ms.
2. **Experiment 2:** `Index Scan using idx_bench_feed`, no `Sort`, ~23 shared buffers touched, <0.2 ms.
3. **Experiment 3:** Despite `idx_bench_status` existing, PostgreSQL ignores it for `status = 'INDEXED'` (or uses an Index-Only Scan if the visibility map is clean) because fetching 96% of rows from the heap via index is slower than scanning sequentially.
4. **Experiment 4:** For `status = 'FAILED'` (1% of rows), PostgreSQL uses `Bitmap Index Scan` + `Bitmap Heap Scan` to touch only the matching pages in physical order.
5. **Experiment 5:** After `VACUUM ANALYZE`, PostgreSQL selects `Index Only Scan using idx_bench_feed_covering` with **`Heap Fetches: 0`** and ~4 buffers touched!

---

## Common Mistakes and Production Failure Scenarios

1. **Implicit type casts silently disabling indexes.** If `id` is `text` and a caller passes an integer `WHERE id = 12345`, PostgreSQL casts the column (`id::integer = 12345`) or mismatches types, preventing B-tree index usage. Always pass parameter types matching the column type.
2. **Deep `OFFSET` degradation (`OFFSET 50000 LIMIT 20`).** Even with a perfect composite index, `OFFSET 50000` forces PostgreSQL to walk and discard 50,000 index entries before returning 20 rows. For very deep feeds, switch to **keyset (cursor) pagination** (`WHERE workspace_id = $1 AND (updated_at, id) < ($2, $3) ORDER BY updated_at DESC, id DESC LIMIT 20`), which stays O(log N) at page 10,000 (as introduced in [API Versioning, Pagination, and Filtering Patterns](/lesson/versioning-pagination-filtering)).
3. **Benchmarking only on tiny dev tables.** A table with 50 rows always triggers a `Seq Scan` because reading 1 heap page is cheaper than reading 2 index pages. Always test query plans against realistic data volumes (`generate_series(1, 100000)`).
4. **Testing `EXPLAIN ANALYZE` on a `DELETE` or `UPDATE` in production without a transaction.** `EXPLAIN ANALYZE` *executes* the statement! Always wrap DML analysis inside `BEGIN; EXPLAIN (ANALYZE, BUFFERS) ...; ROLLBACK;`.
5. **Ignoring `loops > 1` in nested loops.** Seeing `actual time=0.200..0.250 rows=5 loops=10000` means that inner scan took $0.250 \times 10{,}000 = 2{,}500\text{ ms}$, not 0.25 ms!

---

## Exercises and Knowledge Checks

1. **Plan Diagnosis:** You see the following fragment in production:
   ```text
   Index Scan using idx_docs_ws on documents (actual time=0.05..140.2 rows=12 loops=1)
     Index Cond: (workspace_id = 'ws_big')
     Filter: (status = 'FAILED')
     Rows Removed by Filter: 84988
     Buffers: shared hit=42100
   ```
   What is happening, and what exact index fixes it?
   *Verifiable outcome:* PostgreSQL used an index on `workspace_id` alone to fetch all 85,000 rows of `ws_big` from the heap, then discarded 84,988 rows in memory. Fix with a composite index `(workspace_id, status)` or partial index `(workspace_id) WHERE status = 'FAILED'`.
2. **Selectivity Reasoning:** Why does `EXPLAIN (ANALYZE, BUFFERS)` sometimes show `Bitmap Heap Scan` instead of `Index Scan` when matching 3,000 rows out of 100,000?
   *Verifiable outcome:* Fetching 3,000 rows in arbitrary index order causes repeated random visits to the same heap pages. `Bitmap Heap Scan` sorts the matching page numbers first so each heap page is read once sequentially.
3. **Buffer vs Wall-Clock Time:** Why can two identical queries report `Execution Time: 18 ms` on the first run and `Execution Time: 0.4 ms` on the second run while both report `Buffers: shared read=200` then `shared hit=200`?
   *Verifiable outcome:* On the first run, the 200 pages had to be read from disk/OS cache (`shared read`); on the second run they were already warm in PostgreSQL's `shared_buffers` (`shared hit`). Buffer count proves the underlying algorithmic work did not change.

---

## References and Further Reading

- [PostgreSQL Documentation: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL Documentation: Planner/Optimizer Statistics (`ANALYZE`)](https://www.postgresql.org/docs/current/planner-stats.html)
- [Explain Dalibo — Visual PostgreSQL EXPLAIN Analyzer](https://explain.dalibo.com/)
- [CMU 15-721: Advanced Database Systems (Query Optimization)](https://15721.courses.cs.cmu.edu/)
