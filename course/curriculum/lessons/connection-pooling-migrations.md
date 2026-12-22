## Prerequisites and Learning Objectives

Before starting this lesson, review [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io), [Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp), and [Isolation Levels, Concurrency Anomalies, Locks, and Deadlocks](/lesson/isolation-locking-deadlocks).

By the end of this lesson, you will be able to:

- Explain PostgreSQL's **process-per-connection** architecture and why opening a fresh database connection per HTTP request collapses under modest traffic.
- Configure a Node.js **`pg.Pool`** safely: sizing `max`, setting `connectionTimeoutMillis`, `idleTimeoutMillis`, and PostgreSQL's `statement_timeout`, and shutting down cleanly on `SIGTERM`.
- Explain why multi-statement transactions **must borrow a single `PoolClient`** via `pool.connect()` and **always** call `client.release()` in a `finally` block (and never use `pool.query('BEGIN')`!).
- Design **forward-only, idempotent SQL schema migrations** tracked in a `schema_migrations` table.
- Use PostgreSQL **advisory locks (`pg_advisory_xact_lock`)** so multiple starting containers never race to apply the same migration concurrently, and explain why already-applied migration files must never be edited.

---

## The Motivating Engineering Problem: Process Exhaustion and Migration Races

::::visualization{id="trace-database-pool" kind="database" title="Requests wait for a bounded connection pool slot"}
::::

Two subtle operational disasters ambush almost every team the first time they deploy a PostgreSQL-backed API:

### Disaster 1: Connection-Per-Request Collapse

A beginner writes a repository method that calls `const client = new Client(); await client.connect(); await client.query(...); await client.end();` on every HTTP request.

When 300 users hit the API simultaneously:
1. Every request pays a full TCP three-way handshake, TLS negotiation, PostgreSQL authentication handshake, and OS `fork()` cost (~10–40 ms *before* a single SQL query runs).
2. PostgreSQL forks **300 separate OS backend processes**, hitting `max_connections` (default: 100) and rejecting traffic with `FATAL: sorry, too many clients already`.
3. Even if you crank `max_connections` up to 2,000, each PostgreSQL backend process consumes ~5–10 MB of RAM plus OS context-switching and lock-manager contention overhead—crashing the database server under memory exhaustion (OOM).

### Disaster 2: Concurrent Container Boot Migration Race

You deploy 3 replicas of DocuFlow behind a load balancer. All 3 containers boot at the exact same millisecond and run `node scripts/migrate.mjs` before starting NestJS:
- Replica 1 sees `001_workspaces_and_documents.sql` has not been applied and begins `CREATE TABLE workspaces ...`.
- Replica 2 checks at the same instant, also sees `001` unapplied, and runs `CREATE TABLE workspaces ...`.
- Replica 2 crashes with `ERROR: relation "workspaces" already exists`, triggering a crash loop in your orchestrator!

**Connection pooling** solves Disaster 1, and **advisory-locked forward-only migrations** solve Disaster 2.

---

## PostgreSQL's Process-Per-Connection Model and Connection Pooling

Unlike Node.js (single-threaded event loop) or some thread-per-connection servers, PostgreSQL runs a **postmaster** supervisor process that **`fork()`s a dedicated OS process** for every active TCP client connection.

```mermaid
flowchart LR
    Req["1,000 Concurrent HTTP Requests (Node.js Event Loop)"] --> Pool["pg.Pool (max: 10 reusable connections + bounded wait queue)"]
    Pool --> B1["PG Backend Process 1"]
    Pool --> B2["PG Backend Process 2"]
    Pool --> B10["PG Backend Process 10"]
    B1 --> Shared["PostgreSQL Shared Memory (shared_buffers + Lock Table)"]
    B2 --> Shared
    B10 --> Shared
```

A **connection pool** (`pg.Pool`) maintains a small, bounded set of already-authenticated, long-lived TCP connections to PostgreSQL:
- When an HTTP handler needs to run a 2 ms query, it borrows an idle connection from the pool in microseconds, runs the query, and immediately returns the connection to the pool for the next request.
- With just **10 pooled connections**, a Node.js API can easily serve **2,000–5,000 queries per second** (10 connections / 0.002 s per query = 5,000 QPS)!
- When traffic spikes beyond 10 simultaneous in-flight queries, extra requests wait briefly in `pg.Pool`'s internal JavaScript queue rather than overwhelming PostgreSQL with hundreds of processes.

### Sizing and Timeout Configuration (`pg.Pool`)

More connections is **not** faster! Beyond roughly `2 * CPU_cores` to `4 * CPU_cores` active connections across your entire fleet, PostgreSQL spends more CPU time fighting over internal spinlocks and context switches than executing queries—throughput actually *drops*.

```ts
import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,                        // Max open TCP connections per app process
  idleTimeoutMillis: 30_000,      // Close idle connections after 30s
  connectionTimeoutMillis: 2_000, // Fail fast if pool is exhausted for >2s
  statement_timeout: 5_000,       // Abort any single SQL statement running >5s
});
```

Understand why every single one of those four numbers exists:
- **`max: 10`**: If you run 4 DocuFlow containers, `4 * 10 = 40` total DB connections—comfortably under PostgreSQL's default `max_connections = 100` (leaving headroom for migrations, admin `psql`, and monitoring). When scaling to dozens of app containers in production, add an external transaction pooler like **PgBouncer** in front of PostgreSQL.
- **`connectionTimeoutMillis: 2000`**: Without this timeout, a saturated pool queues incoming HTTP requests **forever**, exhausting Node.js memory and causing cascading upstream timeouts. Failing fast after 2 seconds turns overload into clean `503 Service Unavailable` backpressure.
- **`statement_timeout: 5000`**: Passed as a PostgreSQL session parameter. If an accidental missing index or bad query takes 60 seconds, PostgreSQL cancels it after 5 seconds instead of pinning a pool slot indefinitely.
- **`idleTimeoutMillis: 30000`**: Shrinks the pool back down during quiet periods.
- **Pool error listener (`pool.on('error', ...)`):** Always attach an `'error'` listener to `pg.Pool`! If an idle PostgreSQL connection drops (e.g., DB restart or network blip), an unhandled `'error'` event on `pg.Pool` will crash the Node.js process.

---

## The Golden Rule of Pooled Transactions: Never `pool.query('BEGIN')`

This is one of the most dangerous bugs in Node.js + `pg` applications:

```ts
// CATASTROPHICALLY BROKEN — NEVER DO THIS
await pool.query('BEGIN');                   // May execute on Connection #1
await pool.query('INSERT INTO ...');         // May execute on Connection #4 (outside transaction!)
await pool.query('COMMIT');                  // May execute on Connection #7 (WARNING: no transaction!)
// Connection #1 is now stuck "idle in transaction" forever!
```

Each call to `pool.query()` borrows *whichever idle connection happens to be at the front of the pool*, runs **one** statement, and returns it. Therefore:
- **`pool.query()`** is strictly for **single-statement** auto-committed queries.
- **Multi-statement transactions** MUST explicitly check out **one dedicated `PoolClient`** with `const client = await pool.connect()`, run `BEGIN`, all queries, and `COMMIT`/`ROLLBACK` on that exact `client`, and **always** call `client.release()` inside `finally`:

```ts
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // If the connection itself broke, discard it from the pool via release(err)
      client.release(err as Error);
      throw err;
    }
    throw err;
  } finally {
    // Only release normally if not already destroyed above (guard with a flag in production!)
  }
}
```

Notice the subtle edge case in that `catch` block: if `ROLLBACK` itself throws (because the TCP socket died mid-transaction), calling plain `client.release()` puts a broken or dirty connection back into the pool; calling `client.release(true)` (or `client.release(err)`) tells `pg.Pool` to **destroy** that socket and open a fresh replacement later. In Lesson 35 we will write the exact `released` boolean guard inside DocuFlow's `DatabaseService.withTransaction()`.

---

## Forward-Only SQL Migrations and Advisory Locks

Your database schema evolves across every milestone of DocuFlow (`001_workspaces_and_documents.sql`, `002_identity_and_sessions.sql`, ..., `006_webhook_outbox.sql`). Never evolve production schemas by clicking around in a GUI or running ad-hoc SQL manually—nobody can reproduce staging, CI tests, or disaster recovery from manual clicks.

Instead, store schema changes as **versioned, forward-only SQL files** committed in Git right alongside your application code:

```text
migrations/
  001_workspaces_and_documents.sql
  002_identity_and_sessions.sql
  003_document_storage.sql
```

### How a Minimal, Bulletproof Migration Runner Works

1. Connect to PostgreSQL and start a transaction (`BEGIN`).
2. Acquire a **transaction-scoped advisory lock**: `SELECT pg_advisory_xact_lock(84210);`.
   - What is an **advisory lock**? Unlike table or row locks tied to schema objects, an advisory lock is an arbitrary 64-bit integer key (e.g., `84210`, chosen for DocuFlow's migrator) managed by PostgreSQL's lock manager purely for application-level coordination.
   - Because it is `_xact_` (transaction-scoped), PostgreSQL **automatically releases it** when the transaction commits, rolls back, or disconnects—even if the migrator process gets `SIGKILL`ed!
   - If 5 containers boot at once and run `migrate.mjs`, Container 1 acquires lock `84210`, applies `001` and `002`, and commits. Containers 2–5 block cleanly on `pg_advisory_xact_lock(84210)`, wake up after Container 1 commits, see `001` and `002` already recorded in `schema_migrations`, apply 0 files, and exit `0`!
3. Ensure the tracking table exists:
   ```sql
   CREATE TABLE IF NOT EXISTS schema_migrations (
     filename   text PRIMARY KEY,
     applied_at timestamptz NOT NULL DEFAULT now()
   );
   ```
4. Read `migrations/*.sql` sorted lexicographically (`001_...`, `002_...`).
5. For each file, run `INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING`.
   - If `rowCount === 1`: execute the SQL file's contents.
   - If `rowCount === 0`: skip it—already applied!
6. `COMMIT`. Because PostgreSQL supports **transactional DDL** (unlike MySQL, where `CREATE TABLE` implicitly commits!), if migration `003` fails halfway through with a syntax error, `ROLLBACK` undoes *both* the partial DDL changes and the `schema_migrations` insert atomically!

```mermaid
sequenceDiagram
    participant C1 as Container 1 (migrate.mjs)
    participant PG as PostgreSQL
    participant C2 as Container 2 (migrate.mjs)

    C1->>PG: BEGIN then SELECT pg_advisory_xact_lock(84210)
    Note over PG: Lock 84210 granted to Container 1
    C2->>PG: BEGIN then SELECT pg_advisory_xact_lock(84210)
    Note over C2: Blocks safely waiting for Lock 84210
    C1->>PG: INSERT schema_migrations ('001...') -> rowCount=1 -> Run 001 SQL
    C1->>PG: COMMIT (Releases Lock 84210)
    Note over PG: Lock 84210 granted to Container 2
    C2->>PG: INSERT schema_migrations ('001...') ON CONFLICT DO NOTHING -> rowCount=0 (Skip)
    C2->>PG: COMMIT (Exit 0 cleanly)
```

### Why Applied Migrations Must NEVER Be Edited

Suppose you shipped `001_workspaces_and_documents.sql` to staging and production yesterday. Today you realize you want a `description text` column on `documents`.

- **Wrong:** Editing `001_workspaces_and_documents.sql` to add `description text`. Fresh developer laptops and CI will have the column, while **staging and production will skip `001` because it is already in `schema_migrations`**—causing `column "description" does not exist` crashes on deploy!
- **Right:** Treat applied migration files as **immutable append-only history**. Create a new forward file `002_add_document_description.sql` containing `ALTER TABLE documents ADD COLUMN description text;`.
- **Why forward-only (no `down.sql`)?** Running a destructive `down.sql` (`DROP COLUMN` / `DROP TABLE`) in production destroys real customer data created since the deployment. When a production migration has a bug, write a **new forward fix migration** instead of rolling back schema history.

---

## Executable Local Experiment: Simulating Pool Backpressure and Connection Leakage

Run this zero-dependency Node.js experiment to observe:
1. How a bounded pool (`max = 3`, `connectionTimeoutMillis = 150`) serves 12 fast concurrent queries smoothly without opening 12 connections.
2. What happens immediately when a buggy handler forgets `client.release()` (pool starvation -> timeout!).

- **Filename:** `pool-backpressure-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node pool-backpressure-lab.mjs`

**Assembly guide for `pool-backpressure-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Reuse idle connections before opening new ones and queue only at capacity.**

```js part=build-connection-pooling-migrations-pool-backpressure-lab-mjs
class MiniPool {
  constructor({ max, connectionTimeoutMillis }) {
    this.max = max;
    this.connectionTimeoutMillis = connectionTimeoutMillis;
    this.idle = [];
    this.waiters = [];
    this.totalCreated = 0;
  }

  connect() {
    if (this.idle.length > 0) {
      return Promise.resolve(this.idle.pop());
    }
    if (this.totalCreated < this.max) {
      const client = { id: ++this.totalCreated, released: false };
      return Promise.resolve(this.#wrapClient(client));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Connection acquisition timed out after ${this.connectionTimeoutMillis}ms`));
      }, this.connectionTimeoutMillis);
```

A timer limits acquisition time. Remove the waiter on expiry or a future release could hand a client to a request that already failed. Check the queue length after timeout.

**2 · Cancel the pending deadline on successful handoff.**

```js part=build-connection-pooling-migrations-pool-backpressure-lab-mjs
      const waiter = {
        resolve: (client) => {
          clearTimeout(timer);
          resolve(client);
        },
      };
      this.waiters.push(waiter);
    });
  }
```

The wrapper captures the timer created above. Clearing it prevents stray callbacks from retaining state. Check that a quick handoff does not leave the process waiting on the full acquisition timeout.

**3 · Give each checkout a fresh release guard.**

```js part=build-connection-pooling-migrations-pool-backpressure-lab-mjs
  #wrapClient(raw) {
    let active = true;
    return {
      id: raw.id,
      query: async (ms) => new Promise((r) => setTimeout(r, ms)),
      release: () => {
        if (!active) return;
        active = false;
        if (this.waiters.length > 0) {
          const next = this.waiters.shift();
          next.resolve(this.#wrapClient(raw));
        } else {
          this.idle.push(this.#wrapClient(raw));
        }
      },
    };
  }
}
```

A released client goes directly to the oldest waiter or back to idle. Trace two calls to the same release function and verify the second cannot duplicate capacity.

::::exercise{id="build-connection-pooling-migrations-pool-backpressure-lab-mjs-4" type="your-turn" title="Serve twelve requests on three connections"}

Continue `pool-backpressure-lab.mjs` at the current insertion point. Implement runHealthyWorkload() with max 3 and connectionTimeoutMillis 250. Launch twelve tasks concurrently, each awaiting a 20 ms query. Report completions and totalCreated.

:::hint
Use Promise.all over tasks that first await pool.connect().
:::

:::hint
Place release in finally immediately around the query. Return the request and connection IDs for inspection.
:::

:::solution
```js part=build-connection-pooling-migrations-pool-backpressure-lab-mjs
async function runHealthyWorkload() {
  const pool = new MiniPool({ max: 3, connectionTimeoutMillis: 250 });
  const tasks = Array.from({ length: 12 }, async (_, i) => {
    const client = await pool.connect();
    try {
      await client.query(20); // 20ms query
      return { req: i + 1, connId: client.id };
    } finally {
      client.release();
    }
  });
  const results = await Promise.all(tasks);
  console.log('--- Healthy Pool (12 concurrent requests, max=3) ---');
  console.log(`Completed: ${results.length}/12 using only ${pool.totalCreated} TCP connections.`);
}
```

Expect twelve completions on three simulated connections under normal scheduling. Inject a rejected query and inspect idle capacity after other tasks settle. Releasing only after successful work would leak the failed checkout.
:::
::::

::::exercise{id="build-connection-pooling-migrations-pool-backpressure-lab-mjs-5" type="find-the-bug" title="Reproduce pool starvation without slow SQL"}

Continue `pool-backpressure-lab.mjs` at the current insertion point. Build runLeakedWorkload() with max 2 and a 100 ms timeout. Intentionally omit release for three sequential checkouts and catch each error. Predict the first failure and explain a repair.

:::hint
The loop holds capacity even after losing its reference to the wrapper.
:::

:::hint
The third checkout can neither reuse nor create. It must enter the timer path.
:::

:::solution
```js part=build-connection-pooling-migrations-pool-backpressure-lab-mjs
async function runLeakedWorkload() {
  const pool = new MiniPool({ max: 2, connectionTimeoutMillis: 100 });
  console.log('\n--- Leaked Connection Bug (missing release in finally) ---');
  for (let i = 1; i <= 3; i += 1) {
    try {
      const client = await pool.connect();
      console.log(`Request ${i}: acquired conn #${client.id} (FORGOT TO RELEASE!)`);
      // Missing finally { client.release(); }
    } catch (err) {
      console.log(`Request ${i}: FAILED -> ${err.message}`);
    }
  }
}
```

Run the flawed case below and expect request three to time out. Restore the try/finally pattern just practiced around each acquired client and verify that all three complete using a single connection. Increasing max only postpones the leak.
:::
::::

**6 · Run the healthy and faulty schedules in isolation.**

```js part=build-connection-pooling-migrations-pool-backpressure-lab-mjs
await runHealthyWorkload();
await runLeakedWorkload();
```

Separate pools prevent one schedule from stealing capacity from the other. Compare successful completion counts before interpreting elapsed time.

::::complete-implementation{id="build-connection-pooling-migrations-pool-backpressure-lab-mjs" file="pool-backpressure-lab.mjs" title="pool-backpressure-lab.mjs" assembled="true"}
```js
class MiniPool {
  constructor({ max, connectionTimeoutMillis }) {
    this.max = max;
    this.connectionTimeoutMillis = connectionTimeoutMillis;
    this.idle = [];
    this.waiters = [];
    this.totalCreated = 0;
  }

  connect() {
    if (this.idle.length > 0) {
      return Promise.resolve(this.idle.pop());
    }
    if (this.totalCreated < this.max) {
      const client = { id: ++this.totalCreated, released: false };
      return Promise.resolve(this.#wrapClient(client));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Connection acquisition timed out after ${this.connectionTimeoutMillis}ms`));
      }, this.connectionTimeoutMillis);
      const waiter = {
        resolve: (client) => {
          clearTimeout(timer);
          resolve(client);
        },
      };
      this.waiters.push(waiter);
    });
  }
  #wrapClient(raw) {
    let active = true;
    return {
      id: raw.id,
      query: async (ms) => new Promise((r) => setTimeout(r, ms)),
      release: () => {
        if (!active) return;
        active = false;
        if (this.waiters.length > 0) {
          const next = this.waiters.shift();
          next.resolve(this.#wrapClient(raw));
        } else {
          this.idle.push(this.#wrapClient(raw));
        }
      },
    };
  }
}
async function runHealthyWorkload() {
  const pool = new MiniPool({ max: 3, connectionTimeoutMillis: 250 });
  const tasks = Array.from({ length: 12 }, async (_, i) => {
    const client = await pool.connect();
    try {
      await client.query(20); // 20ms query
      return { req: i + 1, connId: client.id };
    } finally {
      client.release();
    }
  });
  const results = await Promise.all(tasks);
  console.log('--- Healthy Pool (12 concurrent requests, max=3) ---');
  console.log(`Completed: ${results.length}/12 using only ${pool.totalCreated} TCP connections.`);
}
async function runLeakedWorkload() {
  const pool = new MiniPool({ max: 2, connectionTimeoutMillis: 100 });
  console.log('\n--- Leaked Connection Bug (missing release in finally) ---');
  for (let i = 1; i <= 3; i += 1) {
    try {
      const client = await pool.connect();
      console.log(`Request ${i}: acquired conn #${client.id} (FORGOT TO RELEASE!)`);
      // Missing finally { client.release(); }
    } catch (err) {
      console.log(`Request ${i}: FAILED -> ${err.message}`);
    }
  }
}
await runHealthyWorkload();
await runLeakedWorkload();
```
::::

### Expected Output

```text
--- Healthy Pool (12 concurrent requests, max=3) ---
Completed: 12/12 using only 3 TCP connections.

--- Leaked Connection Bug (missing release in finally) ---
Request 1: acquired conn #1 (FORGOT TO RELEASE!)
Request 2: acquired conn #2 (FORGOT TO RELEASE!)
Request 3: FAILED -> Connection acquisition timed out after 100ms
```

Notice how fast a single missing `client.release()` kills an entire server: after just `max` requests hit an error path that skipped `release()`, **every subsequent request times out** until the process is restarted!

---

## Common Mistakes and Production Failure Scenarios

1. **Forgetting `await pool.end()` during graceful shutdown.** When NestJS stops on `SIGTERM` (or at the end of a Vitest test suite), open `pg.Pool` TCP sockets keep the Node.js event loop alive, causing tests to hang for 10 seconds before timing out. Always implement `OnApplicationShutdown` (`await this.pool.end()`).
2. **Running `CREATE INDEX CONCURRENTLY` inside a transactional migration block.** PostgreSQL forbids `CREATE INDEX CONCURRENTLY` inside `BEGIN ... COMMIT`. Our Lesson 34 migrator wraps standard DDL inside one transaction; in Module 11 you will learn how to detect `-- non-transactional` migration files when adding concurrent indexes to huge live tables.
3. **Setting `max: 100` on every container.** If you deploy 10 containers each with `max: 100`, your fleet attempts to open 1,000 connections against a PostgreSQL instance configured for `max_connections = 100`. Calculate `containers * pool_max + headroom <= max_connections`.
4. **Using `pool.query()` for `SET LOCAL` or `BEGIN`.** Session-level settings and transactions belong strictly to a single checked-out `PoolClient`, never to the shared `Pool` helper.
5. **Running migrations inside `AppModule` bootstrap without coordination.** Having every API server blindly run DDL on startup without an advisory lock—or without verifying exit codes—creates race conditions during rolling deploys. Run `migrate.mjs` as a dedicated pre-start step (with `pg_advisory_xact_lock` as belt-and-suspenders protection).

---

## Exercises and Knowledge Checks

1. **Pool Sizing Math:** Your PostgreSQL server has `max_connections = 100` (with 15 reserved for superusers, monitoring, and migrations). You run 5 NestJS API containers and 2 background worker containers. What is the maximum safe `pg.Pool` `max` value per container?
   *Verifiable outcome:* Available connections = $100 - 15 = 85$. Across $5 + 2 = 7$ containers, $\lfloor 85 / 7 \rfloor = 12$ max per container (choosing `max: 10` leaves comfortable safety headroom).
2. **Transaction Leak Diagnosis:** Inspect this snippet and identify the exact bug when `stepTwo()` throws:
   ```ts
   const client = await pool.connect();
   await client.query('BEGIN');
   await stepOne(client);
   await stepTwo(client);
   await client.query('COMMIT');
   client.release();
   ```
   *Verifiable outcome:* If `stepTwo()` throws, `ROLLBACK` is never called and `client.release()` is never reached—leaking the connection permanently in an `idle in transaction` state that also blocks `autovacuum`!
3. **Advisory Lock Choice:** Why does DocuFlow's migrator use `pg_advisory_xact_lock(84210)` instead of `pg_advisory_lock(84210)`?
   *Verifiable outcome:* `pg_advisory_xact_lock` is automatically released on `COMMIT` or `ROLLBACK`, whereas session-level `pg_advisory_lock` stays held until explicitly unlocked or session disconnect (risking leaked locks if a pooled connection is reused).

---

## References and Further Reading

- [PostgreSQL Documentation: Advisory Locks](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)
- [node-postgres (`pg`) Documentation: Connection Pooling and Transactions](https://node-postgres.com/features/pooling)
- [PgBouncer Documentation: Transaction Pooling Architecture](https://www.pgbouncer.org/)
- [Brandur Leach: Postgres Queues, Pools, and Connection Sizing](https://brandur.org/postgres-connections)
